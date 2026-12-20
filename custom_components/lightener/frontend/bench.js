/** The screen with the camera: first to aim it, then to follow the measurement. */

import { AimError, calibrate, planSteps, Rig } from "./calibrate.js";
import { Camera, ROLES } from "./camera.js";
import { h, icon } from "./dom.js";
import { luminance, tint, TOLERANCE, toSrgb } from "./measure.js";
import {
  describeAimError,
  describeError,
  describeProblem,
  formatPercent,
  scale,
  statusWord,
  stepName,
} from "./report.js";

const LABELS = { reference: "Reference", target: "Target" };
const TRACE_DOMAIN = 0.4;
const MIN_RADIUS = 0.02;
const MAX_RADIUS = 0.16;

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

export const defaultMarkers = () => ({
  reference: { x: 0.3, y: 0.45, r: 0.06 },
  target: { x: 0.7, y: 0.45, r: 0.06 },
});

export class Bench {
  /**
   * - plan: { reference, target, others, kelvins, color }, as calibrate() needs it, with
   *   the entity_id and name of each light.
   * - onClose({ error }): called once, after everything is stopped.
   */
  constructor({ hass, plan, results, only = null, markers, onClose }) {
    Object.assign(this, { hass, plan, results, only, markers, onClose });
    this.controller = new AbortController();
    this.abortSignal = this.controller.signal;
    this.steps = only
      ? planSteps(plan).filter((step) => step.key === only)
      : planSteps(plan);

    this.video = h("video", { playsinline: true, muted: true, "aria-hidden": "true" });
    this.video.muted = true;
    this.rings = Object.fromEntries(ROLES.map((role) => [role, this.createRing(role)]));
    this.stage = h("div.stage", {}, this.video, Object.values(this.rings));
    this.comparator = h("div.comparator", { role: "img", "aria-label": "The light in both rings, side by side" });
    this.content = h("div.wide", { style: { display: "grid", gap: "14px" } });
    this.status = h("p", { "aria-live": "polite", class: "wide hint" });
    this.element = h(
      "div.bench",
      {},
      this.stage,
      h(
        "div.sheet",
        {},
        this.comparator,
        h("div.halves", { "aria-hidden": "true" }, h("span", {}, "Reference"), h("span", {}, "Target")),
        this.content,
      ),
    );

    this.camera = new Camera(this.video, markers, (frame) => this.showFrame(frame));
    this.resizeObserver = new ResizeObserver(() => this.fitRings());
    this.resizeObserver.observe(this.stage);
    this.video.addEventListener("resize", () => this.fitRings());

    const { signal } = this.controller;
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) {
          this.close("The page went to the background, so the measurement stopped.");
        }
      },
      { signal },
    );
    this.onDisconnected = () =>
      this.close("The connection to Home Assistant was lost, so the measurement stopped.");
    hass.connection.addEventListener("disconnected", this.onDisconnected);
  }

  async open() {
    this.showMessage("Starting the camera", "Allow the camera if your browser asks.");
    try {
      await this.camera.open();
    } catch (error) {
      this.close(describeCameraError(error));
      return;
    }
    if (this.isClosed) {
      this.camera.close();
      return;
    }
    this.keepAwake();

    try {
      const { reference, target, others } = this.plan;
      const endSession = await this.hass.connection.subscribeMessage(
        () => {},
        {
          type: "lightener/calibration/session",
          entity_ids: [reference.entity_id, target.entity_id, ...others],
        },
        // Subscribing again would remember the colors of the measurement.
        { resubscribe: false },
      );
      this.endSession = () => endSession().catch(() => {});
      if (this.isClosed) {
        this.endSession();
        return;
      }
      await Promise.all(
        others.map((entity_id) =>
          this.hass.callService("light", "turn_off", { entity_id }).catch(() => {}),
        ),
      );
      await this.showAim();
    } catch (error) {
      this.close(error.message || String(error));
    }
  }

  close(error = null) {
    if (this.isClosed) return;
    this.isClosed = true;
    this.controller.abort();
    this.resizeObserver.disconnect();
    this.hass.connection.removeEventListener("disconnected", this.onDisconnected);
    this.camera.close();
    this.wakeLock?.release().catch(() => {});
    // Home Assistant puts the lights back as they were.
    this.endSession?.();
    this.onClose({ error });
  }

  async keepAwake() {
    try {
      this.wakeLock = await navigator.wakeLock.request("screen");
      if (this.isClosed) this.wakeLock.release();
    } catch {
      // Not supported, or the battery is low.
    }
  }

  async send(role, { on, brightness, kelvin, rgb }) {
    const { entity_id, name } = this.plan[role];
    const data = { entity_id, transition: 0 };
    if (on) {
      data.brightness = brightness;
      if (rgb) data.rgb_color = rgb;
      else data.color_temp_kelvin = kelvin;
    }
    try {
      await this.hass.callService("light", on ? "turn_on" : "turn_off", data);
    } catch (error) {
      throw new Error(`Home Assistant could not control ${name}: ${error.message || error}`);
    }
  }

  /* Aiming */

  /** Light both lamps in colors nobody can mix up. */
  async sendCues() {
    const { reference, target } = this.plan;
    const isColor = reference.color && target.color;
    this.cues = isColor
      ? { reference: "red", target: "blue" }
      : { reference: "warm white", target: "cool white" };
    for (const role of ROLES) {
      this.rings[role].firstChild.textContent = `${LABELS[role]}, ${this.cues[role]}`;
    }
    await Promise.all([
      this.send("reference", {
        on: true, brightness: 255, ...(isColor ? { rgb: [255, 0, 0] } : { kelvin: reference.kelvin[0] }),
      }),
      this.send("target", {
        on: true, brightness: 255, ...(isColor ? { rgb: [0, 0, 255] } : { kelvin: target.kelvin[1] }),
      }),
    ]);
  }

  async showAim(problem = null) {
    this.element.classList.remove("measuring");
    this.comparator.style.setProperty("--rim", "transparent");
    this.step = null;
    await this.sendCues();
    if (this.isClosed) return;

    const { reference, target } = this.plan;
    const start = h("button.primary", { type: "button", onclick: () => this.measure() }, "Start measuring");
    const size = h("input", {
      type: "range", min: MIN_RADIUS * 100, max: MAX_RADIUS * 100, step: 0.5,
      value: this.markers.reference.r * 100,
      oninput: (event) => this.resizeRings(event.target.value / 100),
    });

    this.sizeInput = size;
    this.show(
      "Put each ring on its light",
      problem ? null : h(
        "p.hint",
        {},
        `${reference.name} is ${this.cues.reference}, ${target.name} is ${this.cues.target}. Aim at the light on the wall, not at the bulbs, and keep the phone still from here on.`,
      ),
      problem
        ? h("div.notice.bad", { role: "alert" }, icon("alert"), h("div", {}, h("b", {}, problem.title), h("p", {}, problem.help)))
        : null,
      h("label.setting", {}, h("span", {}, "Ring size"), size),
      this.createCameraPicker(),
      h("div.actions", {}, start, h("button.secondary", { type: "button", onclick: () => this.close() }, "Cancel")),
    );
    this.fitRings();
  }

  createCameraPicker() {
    const holder = h("div");
    this.camera.list().then((devices) => {
      if (devices.length < 2) return;
      const select = h(
        "select",
        { "aria-label": "Camera", onchange: async () => {
          try {
            await this.camera.open(select.value);
          } catch (error) {
            this.close(describeCameraError(error));
          }
        } },
        devices.map((device, i) =>
          h("option", { value: device.deviceId, selected: device.deviceId === this.camera.deviceId },
            device.label || `Camera ${i + 1}`),
        ),
      );
      holder.append(select);
    }, () => {});
    return holder;
  }

  createRing(role) {
    const ring = h(
      "button.ring",
      { type: "button", "aria-label": `${LABELS[role]} ring. Arrow keys move it, plus and minus resize both.` },
      h("span", {}, LABELS[role]),
    );
    let grab = null;

    ring.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      ring.focus({ preventScroll: true });
      ring.setPointerCapture(event.pointerId);
      const { x, y } = this.toScreen(this.markers[role]);
      grab = { x: event.clientX - x, y: event.clientY - y };
    });
    ring.addEventListener("pointermove", (event) => {
      if (grab) this.moveRing(role, event.clientX - grab.x, event.clientY - grab.y);
    });
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
      ring.addEventListener(type, () => (grab = null));
    }
    ring.addEventListener("keydown", (event) => {
      const step = event.shiftKey ? 24 : 6;
      const move = {
        ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step],
      }[event.key];
      if (move) {
        const { x, y } = this.toScreen(this.markers[role]);
        this.moveRing(role, x + move[0], y + move[1]);
      } else if (["+", "=", "-"].includes(event.key)) {
        this.resizeRings(this.markers[role].r + (event.key === "-" ? -0.005 : 0.005));
      } else return;
      event.preventDefault();
    });
    return ring;
  }

  /** How the picture fits the screen: it covers the stage, so its edges are cut. */
  get view() {
    const { clientWidth: width, clientHeight: height } = this.stage;
    const videoWidth = this.video.videoWidth || width || 1;
    const videoHeight = this.video.videoHeight || height || 1;
    const zoom = Math.max(width / videoWidth, height / videoHeight);
    return {
      width, height, zoom, videoWidth, videoHeight,
      left: (width - videoWidth * zoom) / 2,
      top: (height - videoHeight * zoom) / 2,
    };
  }

  toScreen({ x, y, r }) {
    const { zoom, left, top, videoWidth, videoHeight } = this.view;
    return {
      x: x * videoWidth * zoom + left,
      y: y * videoHeight * zoom + top,
      r: r * Math.min(videoWidth, videoHeight) * zoom,
    };
  }

  moveRing(role, x, y) {
    const { zoom, left, top, videoWidth, videoHeight, width, height } = this.view;
    const { r } = this.toScreen(this.markers[role]);
    Object.assign(this.markers[role], {
      x: (clamp(x, r, width - r) - left) / (videoWidth * zoom),
      y: (clamp(y, r, height - r) - top) / (videoHeight * zoom),
    });
    this.placeRings();
  }

  resizeRings(r) {
    for (const role of ROLES) this.markers[role].r = clamp(r, MIN_RADIUS, MAX_RADIUS);
    if (this.sizeInput) this.sizeInput.value = this.markers.reference.r * 100;
    this.placeRings();
  }

  /** Bring back the rings that ended up outside of the stage, with space for their label. */
  fitRings() {
    if (this.video.videoWidth && !this.element.classList.contains("measuring")) {
      const { width, height } = this.view;
      for (const role of ROLES) {
        const { x, y, r } = this.toScreen(this.markers[role]);
        const side = Math.min(width / 2, Math.max(r, 64));
        const inside = [clamp(x, side, width - side), clamp(y, r + 36, Math.max(r + 36, height - r - 84))];
        if (inside[0] !== x || inside[1] !== y) this.moveRing(role, ...inside);
      }
    }
    this.placeRings();
  }

  placeRings() {
    for (const role of ROLES) {
      const { x, y, r } = this.toScreen(this.markers[role]);
      Object.assign(this.rings[role].style, {
        width: `${2 * r}px`,
        height: `${2 * r}px`,
        transform: `translate(${x - r}px, ${y - r}px)`,
      });
    }
  }

  /* Measuring */

  async measure() {
    this.element.classList.add("measuring");
    for (const role of ROLES) this.rings[role].firstChild.textContent = LABELS[role];
    this.showMessage(
      "Checking the rings",
      "Each light goes off and on again, to see that its ring is the one that changes.",
      true,
    );
    const rig = new Rig({
      camera: this.camera,
      send: (role, command) => this.send(role, command),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => performance.now(),
      signal: this.abortSignal,
      referenceCalibration: this.plan.reference.calibration,
      onReading: (reading) => this.showReading(reading),
    });

    try {
      await calibrate(rig, {
        ...this.plan,
        only: this.only,
        results: this.results,
        onStep: (step) => this.showStep(step),
      });
      this.close();
    } catch (error) {
      if (this.isClosed) return;
      if (!(error instanceof AimError)) {
        this.close(error.message || String(error));
        return;
      }
      if (error.kind === "swapped") {
        const { reference, target } = this.markers;
        [this.markers.reference, this.markers.target] = [target, reference];
      }
      try {
        await this.showAim(describeAimError(error));
      } catch (failure) {
        this.close(failure.message || String(failure));
      }
    }
  }

  showStep(step) {
    if (step.status) {
      this.done = (this.done || new Set()).add(step.key);
      this.status.textContent = `${stepName(step)}: ${statusWord(step)}`;
      this.progress?.style.setProperty("--done", Math.min(1, this.done.size / this.steps.length));
      return;
    }

    this.step = step;
    this.direction = null;
    const position = this.steps.findIndex(({ key }) => key === step.key) + 1;
    this.heading = h("h2", {}, stepName(step));
    this.verdict = h("p.verdict", {}, "Waiting for the lights");
    this.ends = h("div.ends", {}, h("span", {}, " "), h("span", {}, " "));
    this.rows = h("div.rows");
    this.progress = h("div.progress", { "aria-hidden": "true", style: { "--done": (this.done?.size || 0) / this.steps.length } }, h("i"));
    this.comparator.style.setProperty("--rim", "transparent");
    this.content.replaceChildren(
      h("div.now", {}, this.heading, this.verdict),
      h("div.trace", {}, this.ends, this.rows),
      this.progress,
      h("p.hint", {}, position ? `Step ${position} of ${this.steps.length}` : "Checking the result"),
      this.createStop(),
      this.status,
    );
  }

  createStop() {
    const hasResults = () => this.results.steps.size > 0;
    return h(
      "div.actions",
      { style: { "justify-content": "center" } },
      h("button.secondary", { type: "button", onclick: () => this.close() },
        hasResults() ? "Stop and see results" : "Stop"),
    );
  }

  showReading(reading) {
    if (!this.step || this.isClosed) return;
    if (reading.problem) {
      this.verdict.textContent = describeProblem(reading.problem).title;
      return;
    }
    // The same side of the scale always means the same color.
    this.direction ??= reading.pair;
    const [channel, anchor] = this.direction;
    const error = reading.pair[0] === channel ? reading.error : -reading.error;
    const names = ["red", "green", "blue"];

    this.ends.firstChild.textContent = `too ${names[anchor]}`;
    this.ends.lastChild.textContent = `too ${names[channel]}`;
    this.rows.append(scale(TRACE_DOMAIN, [{ error, kind: "after" }]));
    while (this.rows.children.length > 5) this.rows.firstChild.remove();

    const isWhite = this.step.kind === "kelvin";
    const isMatched = Math.abs(error) <= TOLERANCE;
    const green = isWhite ? tint(reading.reference, reading.target) : 0;
    this.verdict.textContent =
      isMatched && Math.abs(green) > 0.05
        ? `Red and blue matched, but ${formatPercent(green)} too ${green > 0 ? "green" : "pink"} for Kelvin to fix`
        : describeError(error, this.direction, isWhite);
    this.comparator.style.setProperty("--rim", isMatched ? "var(--good)" : "transparent");
  }

  /** Show the color of both rings, as if they were equally bright: only color counts. */
  showFrame(frame) {
    const smooth = (this.smooth ||= { reference: [0, 0, 0], target: [0, 0, 0] });
    const even = {};
    for (const role of ROLES) {
      const { rgb } = frame[role];
      smooth[role] = smooth[role].map((v, c) => v + (rgb[c] - v) * 0.4);
      const light = luminance(smooth[role]);
      even[role] = smooth[role].map((v) => (light > 0.001 ? v / light : 0));
    }
    const peak = Math.max(...even.reference, ...even.target) || 1;
    for (const role of ROLES) {
      const channels = even[role].map((v) => (toSrgb((v / peak) * 0.9) / 255).toFixed(4));
      this.comparator.style.setProperty(
        `--${role}`,
        `color(${this.camera.colorSpace} ${channels.join(" ")})`,
      );
    }
  }

  /* What is below the camera */

  showMessage(title, text, canStop = false) {
    this.show(title, h("p.hint", {}, text), canStop ? this.createStop() : null);
  }

  show(title, ...children) {
    const heading = h("h2", { tabindex: "-1" }, title);
    this.content.replaceChildren(
      ...[h("div.now", {}, heading), ...children].filter(Boolean),
    );
    heading.focus({ preventScroll: true });
  }
}

function describeCameraError(error) {
  switch (error.name) {
    case "NotAllowedError":
      return "The camera is blocked for this site. Allow it in the settings of your browser or of the Home Assistant app, and try again.";
    case "NotFoundError":
    case "OverconstrainedError":
      return "This device has no camera that can be used. Open this page on your phone.";
    case "NotReadableError":
      return "Another app is using the camera. Close it and try again.";
    default:
      return error.message || "The camera could not be started.";
  }
}

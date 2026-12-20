/** Reads patches of light from the camera of the phone. */

import { readPatch } from "./measure.js";

const FRAME_INTERVAL = 75;
const FRAME_TIMEOUT = 5000;
/** The most pixels to read from each side of a patch. More only heats the phone. */
const MAX_SIZE = 96;

export const ROLES = ["reference", "target"];

/** Browsers only offer the camera in pages loaded with HTTPS, or from localhost. */
export const isCameraAvailable = () =>
  window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia);

/**
 * The camera to use instead of one that combines several lenses, or undefined.
 *
 * iPhones offer "Back Dual Wide Camera" and the like first. They change of lens by
 * themselves, depending on the light and the distance, and with it the white balance
 * changes, even if it is locked:
 * https://developer.apple.com/documentation/avfoundation/avcapturedevice/devicetype-swift.struct/builtindualwidecamera
 */
export function findSingleLens(devices, deviceId) {
  const current = devices.find((device) => device.deviceId === deviceId);
  if (!/\b(dual|triple)\b/i.test(current?.label || "")) return undefined;
  return devices.find(({ label }) => /^back camera$/i.test(label.trim()));
}

export class Camera {
  /** `markers` has the center and radius of each patch, as a share of the picture. */
  constructor(video, markers = {}, onFrame = () => {}) {
    Object.assign(this, { video, markers, onFrame });
    /** The patches to read. Only one if the other light is somewhere else. */
    this.roles = ROLES;
    this.settings = {};
    this.waiting = [];
    this.canvases = Object.fromEntries(
      ROLES.map((role) => {
        const canvas = document.createElement("canvas");
        // Saturated LEDs don't fit in sRGB. Browsers without P3 ignore this.
        const options = { willReadFrequently: true, colorSpace: "display-p3" };
        return [role, canvas.getContext("2d", options)];
      }),
    );
    const attributes = this.canvases.target.getContextAttributes?.();
    this.colorSpace = attributes?.colorSpace || "srgb";
  }

  async open(deviceId) {
    this.close();
    this.settings = {};
    this.constraints = {
      ...(deviceId
        ? { deviceId: { exact: deviceId } }
        : { facingMode: { ideal: "environment" } }),
      width: { ideal: 1280 },
      height: { ideal: 720 },
    };
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: this.constraints,
    });
    this.stream = stream;
    [this.track] = stream.getVideoTracks();
    this.track.addEventListener("ended", () => {
      if (this.stream === stream) this.fail(new Error("The camera was disconnected"));
    });
    this.video.srcObject = stream;
    await this.video.play();
    if (this.stream === stream) this.loop(stream);
  }

  /** Open the camera of the back, avoiding the ones that change of lens. */
  async openSteady() {
    await this.open();
    // The names are only known once there is permission to use the camera.
    const single = findSingleLens(await this.list().catch(() => []), this.deviceId);
    if (single && this.stream) await this.open(single.deviceId);
  }

  get isLive() {
    return this.track?.readyState === "live";
  }

  close() {
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = this.track = null;
    this.video.srcObject = null;
    this.fail(new Error("The camera was closed"));
  }

  fail(error) {
    this.waiting.splice(0).forEach(({ reject }) => reject(error));
  }

  loop(stream) {
    let last = 0;
    const tick = () => {
      if (this.stream !== stream) return;
      const now = performance.now();
      if (now - last >= FRAME_INTERVAL && this.video.videoWidth) {
        last = now;
        const frame = this.read();
        this.waiting.splice(0).forEach(({ resolve }) => resolve(frame));
        this.onFrame(frame);
      }
      schedule();
    };
    const schedule = () =>
      this.video.requestVideoFrameCallback
        ? this.video.requestVideoFrameCallback(tick)
        : setTimeout(tick, FRAME_INTERVAL);
    schedule();
  }

  read() {
    const { videoWidth: width, videoHeight: height } = this.video;
    return Object.fromEntries(
      this.roles.map((role) => {
        const { x, y, r } = this.markers[role];
        const side = Math.max(8, 2 * r * Math.min(width, height));
        const size = Math.round(Math.min(MAX_SIZE, side));
        const context = this.canvases[role];
        if (context.canvas.width !== size) {
          context.canvas.width = context.canvas.height = size;
          // Blending pixels would hide the clipped ones.
          context.imageSmoothingEnabled = false;
        }
        const left = Math.max(0, Math.min(width - side, x * width - side / 2));
        const top = Math.max(0, Math.min(height - side, y * height - side / 2));
        context.drawImage(this.video, left, top, side, side, 0, 0, size, size);
        return [role, readPatch(context.getImageData(0, 0, size, size).data, size)];
      }),
    );
  }

  next() {
    if (!this.stream) return Promise.reject(new Error("The camera is closed"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("The camera stopped sending pictures")),
        FRAME_TIMEOUT,
      );
      this.waiting.push({
        resolve: (frame) => (clearTimeout(timer), resolve(frame)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
    });
  }

  /** Change settings of the camera. Browsers forget the ones that are not repeated. */
  async apply(changes) {
    const settings = { ...this.settings, ...changes };
    await this.track.applyConstraints({ ...this.constraints, advanced: [settings] });
    this.settings = settings;
  }

  /** Whether the browser says it can keep the white balance as it is. */
  get canLock() {
    const modes = this.track?.getCapabilities?.().whiteBalanceMode;
    return Boolean(modes?.includes("manual"));
  }

  /**
   * Keep the white balance as it is now. Returns whether the browser accepted.
   *
   * What it reports afterwards doesn't tell if it works: Chrome on Android says
   * "continuous" even if it does. So the caller has to test it.
   */
  async lock() {
    if (!this.canLock) return false;
    try {
      await this.apply({ whiteBalanceMode: "manual" });
      return true;
    } catch {
      return false;
    }
  }

  async unlock() {
    if (this.settings.whiteBalanceMode !== "manual") return;
    await this.apply({ whiteBalanceMode: "continuous" });
  }

  /** Lower the exposure, where browsers allow it (Chrome on Android). */
  async darken() {
    const range = this.track?.getCapabilities?.().exposureCompensation;
    if (!range) return false;
    const current =
      this.settings.exposureCompensation ?? this.track.getSettings().exposureCompensation ?? 0;
    const value = Math.max(range.min, current - 1);
    if (value >= current) return false;
    try {
      await this.apply({ exposureCompensation: value });
      return true;
    } catch {
      return false;
    }
  }

  async list() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((device) => device.kind === "videoinput" && device.deviceId);
  }

  get deviceId() {
    return this.track?.getSettings().deviceId;
  }
}

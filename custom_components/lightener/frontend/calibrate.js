/**
 * The calibration procedure: what to send to the lights, and what to conclude.
 *
 * It only talks to the outside through the objects it is given, so the tests run it
 * against simulated lights and a simulated camera.
 */

import {
  applyCurve,
  applyKelvin,
  applyRgb,
  BLUE,
  GREEN,
  luminance,
  mean,
  RED,
  solve,
  summarize,
  tint,
  TOLERANCE,
} from "./measure.js";

export const KELVINS = [2200, 2700, 3000, 3500, 4000, 5000, 6500];
export const LEVELS = [192, 128, 64];

/** Range of the lights without a color temperature mode, for which HA mixes colors. */
const MIXED_KELVIN = [1800, 12000];

const FRAMES_PER_READING = 12;
const FRAMES_TO_SETTLE = 5;
const SETTLED = 0.02;
const SETTLE_TIMEOUT = 8000;
/** How long to wait for a light to react before saying that it doesn't. */
export const RESPONSE_TIMEOUT = 6000;
/** What to wait for the lights until it is known how fast they are. */
export const FIRST_LATENCY = 3000;
const MIN_BRIGHTNESS = 25;

/** The largest part of the light of a patch that may come from somewhere else. */
const MAX_FOREIGN_LIGHT = 0.3;
/** The brightness of both patches is evened out to be within this factor. */
const EVEN = 1.1;
/** The largest mismatch in the colors used to check the result. */
const CHECK_TOLERANCE = 0.08;

const USABLE = ["matched", "closest"];
export const isUsable = (step) => USABLE.includes(step?.status);

const COLOR_MODES = ["hs", "xy", "rgb", "rgbw", "rgbww"];

/** What a light can do, from its state. */
export function capabilities(state) {
  const attributes = state?.attributes || {};
  const modes = attributes.supported_color_modes || [];
  const color = modes.some((mode) => COLOR_MODES.includes(mode));
  const white = modes.includes("color_temp");
  return {
    available: Boolean(state) && !["unavailable", "unknown"].includes(state.state),
    color,
    kelvin: white
      ? [
          attributes.min_color_temp_kelvin || 2000,
          attributes.max_color_temp_kelvin || 6500,
        ]
      : color
        ? MIXED_KELVIN
        : null,
  };
}

/**
 * What is saved for a light. It may be in several Lighteners, and the given one counts
 * first. Otherwise any other that corrects it, as that is how the light is seen.
 */
export function findCalibration(groups, entryId, entityId) {
  const savedIn = (group) =>
    group?.lights.find((light) => light.entity_id === entityId)?.color_calibration;
  return (
    savedIn(groups.find((group) => group.entry_id === entryId)) ||
    groups.map(savedIn).find((saved) => saved && Object.keys(saved).length) ||
    {}
  );
}

/** The color temperatures to measure: the ones the reference light can show. */
export const plannedKelvins = (reference) =>
  reference.kelvin
    ? KELVINS.filter((k) => k >= reference.kelvin[0] && k <= reference.kelvin[1])
    : [];

/** An rgb color with the given channels lit. */
const mix = (entries) => {
  const rgb = [0, 0, 0];
  for (const [channel, value] of entries) rgb[channel] = value;
  return rgb;
};

export class AimError extends Error {
  constructor(kind, details = {}) {
    super(kind);
    this.kind = kind;
    Object.assign(this, details);
  }
}

/**
 * Sends values to both lights and reads them with the camera.
 *
 * - camera.next() resolves to the next frame, { reference, target }, two patches as
 *   returned by readPatch(). camera.darken() lowers the exposure, if it can. See
 *   visits.js for lights that don't fit in one picture.
 * - send(role, command) changes a light. Commands are { on: false } or
 *   { on: true, brightness, kelvin | rgb }.
 * - check() throws if anything makes the readings useless. Called at every frame.
 *
 * Colors for the reference are the requested ones: if it has a calibration of its own,
 * Lightener applies it, so it is applied here too.
 */
export class Rig {
  constructor({
    camera,
    send,
    sleep,
    now,
    signal,
    referenceCalibration = null,
    onReading = () => {},
    check = () => {},
  }) {
    Object.assign(this, { camera, send, sleep, now, signal, onReading, check });
    this.referenceCalibration = referenceCalibration;
    this.brightness = { reference: 255, target: 255 };
    this.colors = { reference: null, target: null };
    /** How long the slowest light takes to change. Measured in checkAim(). */
    this.latency = FIRST_LATENCY;
    this.canDim = true;
  }

  async wait(ms) {
    this.signal?.throwIfAborted();
    await this.sleep(ms);
    this.signal?.throwIfAborted();
  }

  async frame() {
    this.signal?.throwIfAborted();
    const frame = await this.camera.next();
    this.signal?.throwIfAborted();
    this.check();
    return frame;
  }

  async set(role, color) {
    this.signal?.throwIfAborted();
    this.colors[role] = color;
    if (color && role === "reference") {
      const calibration = this.referenceCalibration;
      color = color.rgb
        ? { rgb: applyRgb(calibration, color.rgb) }
        : { kelvin: applyKelvin(calibration, color.kelvin) };
    }
    await this.send(
      role,
      color ? { on: true, brightness: this.brightness[role], ...color } : { on: false },
    );
  }

  async setBoth(reference, target) {
    await Promise.all([this.set("reference", reference), this.set("target", target)]);
  }

  /** Read the frames until they stop changing. Returns null if they never do. */
  async settle() {
    const start = this.now();
    let window = [];

    while (this.now() - start < SETTLE_TIMEOUT) {
      window = [...window.slice(1 - FRAMES_TO_SETTLE), await this.frame()];
      if (window.length < FRAMES_TO_SETTLE) continue;

      // The colors of both patches, and how bright one is compared to the other.
      const looks = window.map((frame) => {
        const patches = Object.values(frame);
        const lights = patches.map(({ rgb }) => luminance(rgb));
        return [
          ...patches.flatMap(({ rgb }, i) =>
            rgb.map((v) => (lights[i] > 0.003 ? v / lights[i] / 3 : 0)),
          ),
          lights[0] / (lights.reduce((sum, light) => sum + light) || 1),
        ];
      });
      const isSteady = looks[0].every((_, i) => {
        const values = looks.map((look) => look[i]);
        return Math.max(...values) - Math.min(...values) < SETTLED;
      });
      if (isSteady) return window;
    }
    return null;
  }

  /** Turn frames into a reading. */
  summarize(frames, pair) {
    return summarize(frames, pair);
  }

  /** Whether there is something to compare this color of the target with. */
  canRead() {
    return true;
  }

  /** Check that the camera sees what it should, before trusting it. */
  aim(color, pair) {
    return checkAim(this, color, pair);
  }

  /** Read what both lights show now. */
  async readOnce(pair) {
    let reading;
    for (let attempt = 0; attempt < 3; attempt++) {
      const settled = await this.settle();
      const frames = settled || [await this.frame()];
      while (frames.length < FRAMES_PER_READING) frames.push(await this.frame());

      reading = this.summarize(frames, pair);
      this.frames = frames;
      if (reading.problem?.kind === "clipped" && attempt === 0) {
        // The camera may still be adapting.
        await this.wait(800);
        continue;
      }
      if (reading.problem) break;

      const half = FRAMES_PER_READING / 2;
      const drift = Math.abs(
        this.summarize(frames.slice(0, half), pair).error -
          this.summarize(frames.slice(half), pair).error,
      );
      if (!settled || drift > TOLERANCE / 2 + 4 * reading.noise) {
        reading.problem = { kind: "unsettled" };
      } else if (reading.noise > TOLERANCE / 3) {
        reading.problem = { kind: "noisy" };
      } else {
        break;
      }
    }
    if (reading.problem) reading.error = null;
    return reading;
  }

  /** Send a color to both lights and read it, changing the brightness if needed. */
  async read(pair, reference, target) {
    await this.setBoth(reference, target);
    await this.wait(this.latency);

    let reading = await this.readOnce(pair);
    let isDimmed = false;

    while (reading.problem?.kind === "clipped") {
      if (!(await this.camera.darken?.())) {
        // Dimming helps if the lights are too bright for the camera. If they are not, it
        // makes up for it, so don't insist: the light of the room would stand out.
        if (!this.canDim || isDimmed || Math.min(...Object.values(this.brightness)) < 100) break;
        isDimmed = true;
        for (const role of ["reference", "target"]) {
          this.brightness[role] = Math.round(this.brightness[role] / 2);
        }
      }
      await this.setBoth(reference, target);
      await this.wait(this.latency);
      reading = await this.readOnce(pair);
    }

    Object.assign(reading, {
      pair,
      sent: { reference, target },
      brightness: { ...this.brightness },
    });
    this.onReading(reading);
    return reading;
  }

  /** Dim the light with the brighter patch until both are about as bright. */
  async evenOut(pair, color) {
    const light = (reading, role) =>
      Math.log(mean(pair.map((channel) => reading[role][channel])));

    const first = await this.read(pair, color, color);
    if (first.problem) return;
    const isTarget = light(first, "target") > light(first, "reference");
    const [role, other] = isTarget ? ["target", "reference"] : ["reference", "target"];

    await solve({
      start: this.brightness[role],
      low: MIN_BRIGHTNESS,
      high: this.brightness[role],
      toU: Math.log,
      fromU: Math.exp,
      slope: 2,
      tolerance: Math.log(EVEN),
      read: async (brightness) => {
        this.brightness[role] = brightness;
        const reading = await this.read(pair, color, color);
        return reading.problem
          ? reading
          : { ...reading, error: light(reading, role) - light(reading, other) };
      },
    });
  }
}

/**
 * Check that each marker is on its light, by switching the lights off in turns.
 *
 * Also finds how long the lights take to react, which every later reading waits for.
 * Throws an AimError when the calibration would be meaningless.
 */
export async function checkAim(rig, color, pair) {
  const look = (frame) => Math.log(
    (luminance(frame.target.rgb) + 1e-5) / (luminance(frame.reference.rgb) + 1e-5),
  );

  rig.latency = FIRST_LATENCY;
  const reading = await rig.read(pair, color, color);
  if (reading.problem) throw new AimError("unreadable", { problem: reading.problem });

  const steady = async () => {
    const frames = await rig.settle();
    if (!frames) throw new AimError("unreadable", { problem: { kind: "unsettled" } });
    return mean(frames.map(look));
  };
  const both = await steady();

  let slowest = 0;
  /** Change a light and wait until it shows. Returns what the camera sees then. */
  const change = async (role, to) => {
    const before = mean((await rig.settle() || [await rig.frame()]).map(look));
    const start = rig.now();
    await rig.set(role, to);
    let changed = false;
    while (!changed && rig.now() - start < RESPONSE_TIMEOUT) {
      changed = Math.abs(look(await rig.frame()) - before) > 0.2;
    }
    const after = await steady();
    if (changed) slowest = Math.max(slowest, rig.now() - start);
    return { changed, after };
  };

  const foreign = {};
  const order = [["target", -1], ["reference", 1]];
  const shifts = {};
  for (const [role, direction] of order) {
    const off = await change(role, null);
    shifts[role] = off.changed ? (off.after - both) * direction : 0;
    foreign[role] = Math.exp(-shifts[role]);
    await change(role, color);
  }

  if (shifts.target < -0.5 && shifts.reference < -0.5) throw new AimError("swapped");
  for (const [role] of order) {
    if (Math.abs(shifts[role]) < 0.2) throw new AimError("not-on-light", { role });
    if (foreign[role] > MAX_FOREIGN_LIGHT) {
      throw new AimError("overlap", { role, share: Math.min(1, foreign[role]) });
    }
  }

  // Includes the time the frames took to look steady, so it has some margin.
  rig.latency = Math.max(300, slowest);
  return { foreign, latency: rig.latency };
}

/** Find the Kelvin to send to the target so it looks like the reference. */
export async function calibrateKelvin(rig, { kelvin, target }) {
  const [low, high] = target.kelvin;

  const step = await solve({
    start: applyKelvin(target.calibration, kelvin),
    low,
    high,
    // In mireds, the blue to red ratio of white light changes evenly.
    toU: (k) => -1e6 / k,
    fromU: (u) => (u < 0 ? -1e6 / u : high),
    slope: 0.007,
    read: (k) => rig.read([BLUE, RED], { kelvin }, { kelvin: k }),
  });

  const last = step.readings.at(-1);
  return {
    ...step,
    key: `kelvin-${kelvin}`,
    kind: "kelvin",
    asked: kelvin,
    limit: step.status === "range" ? step.value : null,
    tint: last.problem ? null : tint(last.reference, last.target),
  };
}

/**
 * The colors used to measure each channel, as asked. None is very saturated: cameras go
 * by green to set the exposure, so with little of it, the other channels clip.
 */
export const FULL_COLORS = {
  [RED]: [255, 255, 0],
  [BLUE]: [255, 255, 255],
};
/** The second one is for when the first one can't be read. */
export const levelColors = (channel, level) => {
  if (channel !== GREEN) return [mix([[GREEN, 255], [channel, level]])];
  return { 192: [[255, 192, 0]], 128: [[255, 128, 0], [128, 128, 0]], 64: [[128, 64, 0], [64, 64, 0]] }[level];
};
const anchorOf = (channel) => (channel === GREEN ? RED : GREEN);

/** Find the value of a channel that makes a color of the target match the reference. */
const solveChannel = (rig, { channel, anchor, asked, others, start }) =>
  solve({
    start,
    low: 1,
    high: 255,
    toU: Math.log,
    fromU: Math.exp,
    slope: 1.5,
    read: (value) =>
      rig.read(
        [channel, anchor],
        { rgb: asked },
        { rgb: others.map((other, c) => (c === channel ? value : other)) },
      ),
  });

/**
 * Find how strong each channel of the target must be at full strength.
 *
 * Which channel is too strong only shows relative to another one, so red and blue are
 * compared with green. The target can't exceed 255, so the weakest one stays there.
 */
export async function calibrateFull(rig, { target = {}, onStep = () => {} } = {}) {
  const full = toFullStrength(applyRgb(target.calibration, [255, 255, 255]));
  const { [GREEN]: savedGreen } = full;

  const steps = {};

  /** Match two channels by weakening one. `fixed` is only weakened if it must. */
  const match = async (channel) => {
    const fixed = GREEN;
    const info = fullStep(channel);
    onStep(info);
    const asked = FULL_COLORS[channel];
    const others = () => asked.map((value, c) => value && full[c]);

    let changed = channel;
    let step = await solveChannel(rig, {
      channel, anchor: fixed, asked, others: others(), start: full[channel],
    });
    if (step.status === "range" && step.value === 255) {
      // The channel is too weak even at its full strength.
      const first = step;
      full[channel] = 255;
      changed = fixed;
      step = await solveChannel(rig, {
        channel: fixed, anchor: channel, asked, others: others(), start: full[fixed],
      });
      step.before = first.before;
      step.readings = [...first.readings, ...step.readings];
      // The other way around, to compare it with the first one.
      if (step.after !== null) step.after = -step.after;
    }
    if (isUsable(step)) full[changed] = step.value;

    const previous = steps[info.key];
    if (previous) {
      step.before = previous.before;
      step.readings = [...previous.readings, ...step.readings];
    }
    // The first reading only tells how it was if green still is what it was.
    else if (channel !== RED && full[fixed] !== savedGreen) step.before = null;
    steps[info.key] = { ...step, ...info, value: [full[fixed], full[channel]] };
    onStep(steps[info.key]);
    return isUsable(step);
  };

  const matchAll = async () => {
    if (!(await match(RED))) return false;
    const green = full[GREEN];
    if (!(await match(BLUE))) return false;
    if (full[GREEN] === green) return true;
    // Green became weaker, so red has to follow.
    full[RED] = Math.max(1, Math.round((full[RED] * full[GREEN]) / green));
    return match(RED);
  };

  let isComplete = await matchAll();
  if (isComplete && Math.max(...full) < 250) {
    // The saved calibration made the light dimmer than it has to be.
    full.splice(0, 3, ...toFullStrength(full));
    isComplete = await matchAll();
  }

  return isComplete ? full : null;
}

/** The same color with its strongest channel at 255. */
const toFullStrength = (rgb) =>
  rgb.map((value) => Math.max(1, Math.round((value * 255) / Math.max(1, ...rgb))));

const fullStep = (channel) => ({
  key: `full-${channel}`,
  kind: "full",
  channels: [GREEN, channel],
});

/** Find the value to send for a channel at part of its strength. */
export async function calibrateLevel(rig, { channel, level, results, target }) {
  const { full, steps } = results;
  const saved = target.calibration?.rgb?.["rgb"[channel]];
  const start = Math.round(
    (applyCurve(saved, level) * full[channel]) / Math.max(1, applyCurve(saved, 255)),
  );
  /** What was found for a channel, or null if it couldn't be. */
  const find = (c, value) => {
    if (value === 0) return 0;
    if (value === 255) return full[c];
    const step = steps.get(levelStep(c, value).key);
    return isUsable(step) ? step.value : null;
  };

  let step = null;
  for (const asked of levelColors(channel, level)) {
    const others = asked.map((value, c) => (c === channel ? value : find(c, value)));
    if (others.includes(null) || !rig.canRead({ rgb: asked })) continue;
    step = await solveChannel(rig, { channel, anchor: anchorOf(channel), asked, others, start });
    if (!["dark", "clipped"].includes(step.status)) break;
  }
  // The first reading has the other channel corrected already, so it is no "before".
  return step
    ? { ...step, before: null, ...levelStep(channel, level) }
    : { ...levelStep(channel, level), status: "blocked", before: null, after: null, readings: [] };
}

const levelStep = (channel, level) => ({
  key: `level-${channel}-${level}`,
  kind: "level",
  channel,
  asked: level,
});

/**
 * Colors that were not used to find the curves, to check them. They are read with the
 * calibration the light had before, and with the new one.
 */
export const CHECKS = [
  { label: "pink", rgb: [255, 192, 192], pair: [BLUE, RED] },
  { label: "mint", rgb: [128, 255, 192], pair: [BLUE, GREEN] },
];

const checkStep = (check) => ({ key: `check-${check.label}`, kind: "check", ...check });

export async function checkColor(rig, { check, target, calibration }) {
  const read = (c) =>
    rig.read(check.pair, { rgb: check.rgb }, { rgb: applyRgb(c, check.rgb) });
  const before = await read(target.calibration);
  const after = await read(calibration);
  const problem = after.problem || before.problem;

  return {
    ...checkStep(check),
    status: problem
      ? problem.kind
      : Math.abs(after.error) <= CHECK_TOLERANCE
        ? "agrees"
        : "disagrees",
    before: before.error,
    after: after.error,
    readings: [before, after],
  };
}

/** Green is compared with the levels of red, so it goes last. */
const CHANNELS = [RED, BLUE, GREEN];

/** The steps of a calibration, in order, as shown before they are measured. */
export const planSteps = ({ kelvins, color }) => [
  ...kelvins.map((asked) => ({ key: `kelvin-${asked}`, kind: "kelvin", asked })),
  ...(color
    ? [
        fullStep(RED),
        fullStep(BLUE),
        ...CHANNELS.flatMap((c) => LEVELS.map((level) => levelStep(c, level))),
        ...CHECKS.map(checkStep),
      ]
    : []),
];

/** Every color the reference has to show for a plan, with the channels to read in it. */
export const referenceColors = ({ kelvins, color }) => [
  ...kelvins.map((kelvin) => ({ color: { kelvin }, pair: [BLUE, RED] })),
  ...(color
    ? [
        ...[RED, BLUE].map((c) => ({ color: { rgb: FULL_COLORS[c] }, pair: [c, GREEN], isNeeded: true })),
        ...CHANNELS.flatMap((c) =>
          LEVELS.flatMap((level) =>
            levelColors(c, level).map((rgb, i) => ({
              color: { rgb }, pair: [c, anchorOf(c)], isSpare: i > 0,
            })),
          ),
        ),
        ...CHECKS.map(({ rgb, pair }) => ({ color: { rgb }, pair })),
      ]
    : []),
];

/**
 * Measure everything in the plan, or only one step of it.
 *
 * `results` is { steps: Map, full }, and is filled while measuring: if this is aborted
 * or fails, what was measured so far is still good. `onStep` gets each step when it
 * starts, without a status, and when it ends.
 */
export async function calibrate(
  rig,
  { reference, target, kelvins, color, only = null, results, onStep = () => {} },
) {
  const finish = (step) => {
    results.steps.set(step.key, step);
    onStep(step);
    return step;
  };
  const isWanted = (key) => only === null || only === key;

  const hasKelvin = reference.kelvin && target.kelvin;
  const neutral = hasKelvin
    ? { kelvin: middle(reference.kelvin, target.kelvin) }
    : YELLOW;
  const pair = hasKelvin ? [RED, BLUE] : [RED, GREEN];
  results.aim = await rig.aim(neutral, pair);

  if (color && only === null) {
    // Saturated colors are the hardest ones for the camera. Better to know it now.
    for (const channel of [RED, BLUE]) {
      const rgb = FULL_COLORS[channel];
      const { problem } = await rig.read([channel, GREEN], { rgb }, { rgb });
      if (problem) throw new AimError("unreadable", { problem });
    }
  }

  const wantedKelvins = kelvins.filter((kelvin) => isWanted(`kelvin-${kelvin}`));
  if (wantedKelvins.length) await rig.evenOut(pair, neutral);
  for (const kelvin of wantedKelvins) {
    onStep({ key: `kelvin-${kelvin}`, kind: "kelvin", asked: kelvin });
    finish(await calibrateKelvin(rig, { kelvin, target }));
  }

  if (!color || only?.startsWith("kelvin")) return results;

  await rig.evenOut([RED, GREEN], YELLOW);

  if (only === null || only.startsWith("full")) {
    // Everything else depends on this, so the rest is measured again.
    only = null;
    results.full = null;
    for (const [key, step] of results.steps) {
      if (step.kind !== "kelvin") results.steps.delete(key);
    }
    results.full = await calibrateFull(rig, {
      target,
      onStep: (step) => (step.status ? finish(step) : onStep(step)),
    });
    if (!results.full) return results;
  }

  for (const channel of CHANNELS) {
    for (const level of LEVELS) {
      const info = levelStep(channel, level);
      if (!isWanted(info.key)) continue;
      onStep(info);
      const step = finish(await calibrateLevel(rig, { channel, level, results, target }));
      // If it is too dark to see, the lower ones are too.
      if (step.status === "dark" && only === null) break;
    }
  }

  // The checks use the whole curve, so any change to it calls for them.
  for (const check of CHECKS) {
    onStep(checkStep(check));
    finish(await checkColor(rig, { check, target, calibration: buildCalibration(results) }));
  }
  return results;
}

const YELLOW = { rgb: FULL_COLORS[RED] };

/** A color temperature both lights can show, as close to 4000 K as possible. */
export function middle([lowA, highA], [lowB, highB]) {
  const low = Math.max(lowA, lowB);
  const high = Math.max(low, Math.min(highA, highB));
  return Math.max(low, Math.min(high, 4000));
}

/** The calibration, in the format of Lightener, that results from the measurements. */
export function buildCalibration({ steps, full }) {
  const calibration = {};
  const usable = [...steps.values()].filter(isUsable).sort((a, b) => a.asked - b.asked);
  const toCurve = (list) =>
    Object.fromEntries(list.map((step) => [String(step.asked), String(step.value)]));

  const kelvin = usable.filter((step) => step.kind === "kelvin");
  if (kelvin.length) calibration.color_temp = toCurve(kelvin);

  if (full) {
    calibration.rgb = {};
    for (const channel of [RED, GREEN, BLUE]) {
      calibration.rgb["rgb"[channel]] = {
        ...toCurve(usable.filter((s) => s.kind === "level" && s.channel === channel)),
        255: String(full[channel]),
      };
    }
  }
  return calibration;
}

/** Points that go down while the request goes up. A light doesn't: a reading is wrong. */
export function findReversals(calibration) {
  const curves = {
    Kelvin: calibration.color_temp,
    Red: calibration.rgb?.r,
    Green: calibration.rgb?.g,
    Blue: calibration.rgb?.b,
  };
  return Object.entries(curves).flatMap(([name, curve]) => {
    const points = Object.entries(curve || {}).map((point) => point.map(Number));
    points.sort((a, b) => a[0] - b[0]);
    return points
      .filter(([, output], i) => i && output < points[i - 1][1])
      .map(([input]) => ({ name, input }));
  });
}

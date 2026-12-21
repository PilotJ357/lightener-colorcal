/**
 * The arithmetic of the calibration. No DOM, no Home Assistant, no camera.
 *
 * Everything is based on one number, the mismatch between the two lights:
 *
 *   ln( (target c / target a) / (reference c / reference a) )
 *
 * where c and a are two color channels, seen by the same camera in the same frame.
 * Exposure multiplies all four readings, and white balance multiplies both readings of
 * a channel, so both cancel out. That is why the camera does not have to be locked.
 *
 * With one picture per light, exposure still cancels out, as c and a are always from the
 * same frame. White balance doesn't, so then it has to be locked. See visits.js.
 */

export const RED = 0;
export const GREEN = 1;
export const BLUE = 2;

/** Mismatch at which two lights count as matched. 0.02 is about 2%, or 3 mireds. */
export const TOLERANCE = 0.02;

/** Pixels from this value up hit the limit of the camera, so their value means nothing. */
const CLIPPED_PIXEL = 250;
/** How much of a patch may be clipped. */
const CLIPPED_SHARE = 0.02;
/** Below this linear value (13 of 255) there is more noise and rounding than light. */
const DARK = 0.004;

/** From the 8 bit values of a camera or a screen (sRGB) to linear light, 0 to 1. */
export const TO_LINEAR = Float64Array.from({ length: 256 }, (_, value) => {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
});

/** From linear light to sRGB, 0 to 255. */
export function toSrgb(linear) {
  const v = Math.max(0, Math.min(1, linear));
  return 255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
}

/**
 * Average the pixels inside the circle that fits a square RGBA image.
 *
 * Returns the mean linear light of each channel and the share of clipped pixels.
 */
export function readPatch(pixels, size) {
  const rgb = [0, 0, 0];
  const clipped = [0, 0, 0];
  const center = (size - 1) / 2;
  const limit = (size / 2) ** 2;
  let count = 0;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if ((x - center) ** 2 + (y - center) ** 2 > limit) continue;
      const offset = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) {
        const value = pixels[offset + c];
        rgb[c] += TO_LINEAR[value];
        if (value >= CLIPPED_PIXEL) clipped[c]++;
      }
      count++;
    }
  }

  return { rgb: rgb.map((v) => v / count), clipped: clipped.map((v) => v / count) };
}

export const luminance = (rgb) => (rgb[0] + rgb[1] + rgb[2]) / 3;

/** The mismatch of channel c relative to channel a. Positive: the target has too much c. */
export function mismatch(reference, target, [c, a]) {
  return Math.log((target[c] * reference[a]) / (target[a] * reference[c]));
}

/** How much greener (positive) or pinker the target is. Kelvin can't correct this. */
export function tint(reference, target) {
  const green = (rgb) => Math.log(rgb[GREEN] / Math.sqrt(rgb[RED] * rgb[BLUE]));
  return green(target) - green(reference);
}

/** A mismatch as people read it: 0.2 is 22% too much. */
export const toPercent = (error) => (Math.exp(Math.abs(error)) - 1) * 100;

export const mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;

const meanRgb = (patches) =>
  [0, 1, 2].map((c) => mean(patches.map((patch) => patch.rgb[c])));

/**
 * Turn several frames into one reading of a pair of channels.
 *
 * `problem` tells why the reading can't be trusted, if so, and `error` is then null.
 * Nothing is ever estimated from a reading with a problem.
 */
export function summarize(frames, pair) {
  const reading = {
    reference: meanRgb(frames.map((f) => f.reference)),
    target: meanRgb(frames.map((f) => f.target)),
    frames: frames.length,
    error: null,
    noise: null,
    problem: null,
  };

  for (const kind of ["clipped", "dark"]) {
    for (const role of ["reference", "target"]) {
      for (const channel of pair) {
        const isWrong =
          kind === "clipped"
            ? mean(frames.map((f) => f[role].clipped[channel])) > CLIPPED_SHARE
            : reading[role][channel] < DARK ||
              frames.some((f) => !(f[role].rgb[channel] > 0));
        if (isWrong) {
          reading.problem = { kind, role, channel };
          return reading;
        }
      }
    }
  }

  const errors = frames.map((f) => mismatch(f.reference.rgb, f.target.rgb, pair));
  reading.error = mean(errors);
  reading.noise = Math.sqrt(
    mean(errors.map((e) => (e - reading.error) ** 2)) / Math.max(1, errors.length - 1),
  );

  return reading;
}

/**
 * Find the value to send to the target so the mismatch is zero, by trying.
 *
 * `read(value)` sends a whole number to the light and returns a reading. `toU` and
 * `fromU` convert the value to a scale that grows with it, on which the mismatch is
 * about a straight line. `slope` is the first guess of how steep that line is. From
 * there on, the readings tell.
 *
 * Returns { status, value, before, after, readings } with one of these statuses:
 * - matched: the mismatch is within the tolerance.
 * - closest: no value gets closer, as the steps of the light are too coarse.
 * - range: the match is beyond the limits of the light.
 * - unresponsive: the color doesn't follow what is sent.
 * - unstable: the readings never agreed on a value.
 * - clipped, dark, noisy, unsettled: the camera could not measure it.
 */
export async function solve({
  read,
  start,
  low,
  high,
  toU = (value) => value,
  fromU = (u) => u,
  slope,
  tolerance = TOLERANCE,
  maxReadings = 9,
}) {
  const clamp = (value) => Math.max(low, Math.min(high, Math.round(value)));
  const readings = [];
  let below = null; // The closest reading with too little...
  let above = null; // ...and too much.
  let value = clamp(start);

  const finish = (status, reading) => ({
    status,
    value: reading.value,
    before: readings[0].error,
    after: reading.error,
    readings,
  });

  while (readings.length < maxReadings) {
    const reading = { value, u: toU(value), ...(await read(value)) };
    readings.push(reading);

    if (reading.problem) return finish(reading.problem.kind, reading);
    if (Math.abs(reading.error) <= tolerance) return finish("matched", reading);

    const previous = readings.at(-2);
    if (previous) {
      // Big changes must be visible.
      const expected = Math.abs(slope * (reading.u - previous.u));
      const seen = Math.abs(reading.error - previous.error);
      if (expected > 0.15 && seen < expected * 0.1) {
        return finish("unresponsive", reading);
      }
    }

    if (reading.error < 0) {
      if (!below || reading.u > below.u) below = reading;
    } else if (!above || reading.u < above.u) {
      above = reading;
    }

    let next;
    if (below && above) {
      if (Math.abs(below.value - above.value) <= 1) break;
      // Where a line between both crosses zero, but always well inside of them.
      const share = -below.error / (above.error - below.error);
      const inside = Math.max(0.1, Math.min(0.9, share));
      next = clamp(fromU(below.u + inside * (above.u - below.u)));
      const [first, last] = [below.value, above.value].sort((a, b) => a - b);
      next = Math.max(first + 1, Math.min(last - 1, next));
    } else {
      const isAtLimit = value === (reading.error > 0 ? low : high);
      if (isAtLimit) return finish("range", reading);

      let step = slope;
      if (previous && reading.u !== previous.u) {
        const measured = (reading.error - previous.error) / (reading.u - previous.u);
        step = Math.max(slope / 4, Math.min(slope * 4, measured));
      }
      next = clamp(fromU(reading.u - reading.error / step));
      if (next === value) next = value + (reading.error > 0 ? -1 : 1);
    }
    value = next;
  }

  const best = [below, above]
    .filter(Boolean)
    .reduce((a, b) => (Math.abs(a.error) <= Math.abs(b.error) ? a : b));
  const isClosest =
    below && above && Math.abs(below.value - above.value) <= 1
      ? Math.abs(best.error) <= tolerance * 5
      : Math.abs(best.error) <= tolerance * 2;
  return finish(isClosest ? "closest" : "unstable", best);
}

/** Round as Python does: halves go to the even number. */
function roundHalfEven(value) {
  const floor = Math.floor(value);
  const rest = value - floor;
  if (rest !== 0.5) return Math.round(value);
  return floor % 2 === 0 ? floor : floor + 1;
}

/**
 * Apply a saved curve, with the same result as `Curve.apply` in calibration.py.
 *
 * Tests compare both against tests/frontend/curves.json.
 */
export function applyCurve(curve, value, defaultMin = 0, defaultMax = 255) {
  const points = Object.entries(curve || {}).map(([k, v]) => [Number(k), Number(v)]);
  if (!points.length) return value;

  points.sort((a, b) => a[0] - b[0]);
  if (points[0][0] > defaultMin) points.unshift([defaultMin, defaultMin]);
  if (points.at(-1)[0] < defaultMax) points.push([defaultMax, defaultMax]);

  const edge = Math.max(points[0][0], Math.min(points.at(-1)[0], Math.round(value)));
  const end = Math.max(1, points.findIndex(([input]) => input >= edge));

  const [a, c] = points[end - 1];
  const [b, d] = points[end];
  return roundHalfEven(c + ((edge - a) * (d - c)) / (b - a)) + Math.round(value) - edge;
}

export const applyKelvin = (calibration, kelvin) =>
  Math.max(1000, applyCurve(calibration?.color_temp, kelvin, 1800, 6500));

export const applyRgb = (calibration, rgb) =>
  rgb.map((value, c) => applyCurve(calibration?.rgb?.["rgb"[c]], value));

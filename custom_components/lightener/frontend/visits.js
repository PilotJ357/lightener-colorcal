/**
 * Measuring lights that don't fit in one picture: first the reference, and then, after
 * walking there with the phone, each target.
 *
 * The mismatch is the difference between two ratios of channels, one per light:
 *
 *   ln(target c / target a) - ln(reference c / reference a)
 *
 * Each ratio comes from one frame, so exposure cancels out in it. White balance only
 * cancels out between both, and only if it is the same for both. So it gets locked, and
 * that is tested at every light, as some phones accept the lock and ignore it.
 *
 * What was read from the reference is kept as frames. Comparing with them is then the
 * same as comparing with a light in the same picture.
 */

import {
  AimError,
  FIRST_LATENCY,
  middle,
  referenceColors,
  RESPONSE_TIMEOUT,
  Rig,
} from "./calibrate.js";
import { BLUE, luminance, mean, RED, summarize, TOLERANCE } from "./measure.js";

/** What the white balance of a phone needs to adapt to a new light. */
const ADAPTING = 4000;
/** The patch must lose this share of its light, at least, when its light goes off. */
const MIN_DROP = 0.5;
/** The part of a change of color that has to show, of what an ideal camera would see. */
const MIN_CHANGE = 0.4;
const CHANGE_PER_MIRED = 0.007;

const WHITE = [BLUE, RED];
const keyOf = (color) => JSON.stringify(color);
const ratio = ({ rgb }) => Math.log((rgb[BLUE] + 1e-5) / (rgb[RED] + 1e-5));

/** What was read from the reference, by the color that was asked of it. */
export class Profile {
  constructor({ kelvins, color }) {
    Object.assign(this, { kelvins, color, isComplete: false });
    this.frames = new Map();
  }

  has(color) {
    return this.frames.has(keyOf(color));
  }

  get(color) {
    return this.frames.get(keyOf(color));
  }

  set(color, frames) {
    this.frames.set(keyOf(color), frames);
  }
}

/** A Rig with only one light in the picture. Its frames are { [role]: patch }. */
export class VisitRig extends Rig {
  constructor({ role, range, profile, ...options }) {
    super(options);
    // The range is the one of the light, in Kelvin.
    Object.assign(this, { role, range, profile });
    // The exposure would make up for it, and the light of the room would weigh more.
    this.canDim = false;
  }

  async setBoth(reference, target) {
    this.colors = { reference, target };
    await this.set(this.role, this.colors[this.role]);
  }

  summarize(frames, pair) {
    if (this.role === "reference") {
      // There is nothing to compare it with yet, but it has to be steady and readable.
      const patches = frames.map((frame) => frame.reference);
      const still = {
        rgb: [0, 1, 2].map((c) => mean(patches.map(({ rgb }) => rgb[c]))),
        clipped: [0, 0, 0],
      };
      return summarize(patches.map((reference) => ({ reference, target: still })), pair);
    }
    const stored = this.profile.get(this.colors.reference);
    if (!stored) throw new Error(`${keyOf(this.colors.reference)} was not read from the reference`);
    return summarize(
      frames.map(({ target }, i) => ({ reference: stored[i % stored.length], target })),
      pair,
    );
  }

  canRead(reference) {
    return this.profile.has(reference);
  }

  /** There is no other light to be as bright as. */
  async evenOut() {}

  aim() {
    return checkVisit(this);
  }

  /** The average of the light in the patch, once it is steady. */
  async steady() {
    const frames = await this.settle();
    if (!frames) throw new AimError("unreadable", { problem: { kind: "unsettled" } });
    return mean(frames.map((frame) => ratio(frame[this.role])));
  }
}

/**
 * Check that the ring is on the light, that the white balance is really locked, and how
 * long the light takes to react. Throws an AimError otherwise.
 */
async function checkVisit(rig) {
  const { role, range } = rig;
  const kelvin = middle(range, range);
  const neutral = { kelvin };
  const mired = (k) => 1e6 / k;
  const distance = (k) => Math.abs(mired(k) - mired(kelvin));
  const far = { kelvin: distance(range[0]) > distance(range[1]) ? range[0] : range[1] };
  const light = async () => luminance((await rig.frame())[role].rgb);

  await rig.set(role, neutral);
  await rig.wait(FIRST_LATENCY);
  const first = await rig.steady();

  let start = rig.now();
  await rig.set(role, far);
  while (
    rig.now() - start < RESPONSE_TIMEOUT &&
    Math.abs(ratio((await rig.frame())[role]) - first) < 0.1
  );
  await rig.steady();
  // Includes the time the frames took to look steady, so it has some margin.
  rig.latency = Math.max(300, rig.now() - start);
  // The end of a slow fade looks steady too.
  await rig.wait(rig.latency / 4);
  const second = await rig.steady();

  // The exposure soon makes up for a light that goes off, so what counts is the darkest
  // moment. The room has that share of the light of the ring at most.
  const before = await light();
  start = rig.now();
  let end = start + RESPONSE_TIMEOUT;
  let darkest = 1;
  await rig.set(role, null);
  while (rig.now() < end) {
    const share = (await light()) / before;
    if (darkest > MIN_DROP && share <= MIN_DROP) end = rig.now() + rig.latency + 500;
    darkest = Math.min(darkest, share);
  }
  if (darkest > MIN_DROP) throw new AimError("not-on-light", { role, isAlone: true });

  // If it is not locked, the camera hides part of the change, or goes on to hide it.
  await rig.set(role, far);
  await rig.wait(rig.latency + ADAPTING);
  const third = await rig.steady();
  const expected = CHANGE_PER_MIRED * distance(far.kelvin);
  const seen = Math.abs(second - first);
  if (seen < MIN_CHANGE * expected) {
    throw new AimError("not-locked", { seen, expected });
  }
  if (Math.abs(third - second) > TOLERANCE) {
    throw new AimError("not-locked", { change: third - second });
  }
  return { foreign: { [role]: darkest }, latency: rig.latency };
}

/**
 * Read everything from the reference that its targets will be compared with.
 *
 * `onStep` gets each step, its position and the number of them before it is read.
 */
export async function measureReference(rig, { onStep = () => {} } = {}) {
  const { camera, profile, range } = rig;
  const neutral = { kelvin: middle(range, range) };
  profile.frames.clear();
  profile.isComplete = false;

  // Lock it at a white in the middle, so no color ends up too far from it.
  await camera.unlock();
  await rig.set("reference", neutral);
  await rig.wait(FIRST_LATENCY + ADAPTING);
  if (!(await camera.lock())) throw new AimError("no-lock");
  await rig.wait(500);

  await rig.aim();

  const read = async ({ color, pair }) => {
    const reading = await rig.read(pair, color, null);
    profile.set(color, rig.frames);
    return reading;
  };
  const first = await read({ color: neutral, pair: WHITE });
  if (first.problem) throw new AimError("unreadable", { problem: first.problem });
  const start = mean(rig.frames.map((frame) => ratio(frame.reference)));

  const steps = referenceColors(profile);
  let problem = null;
  for (const [i, step] of steps.entries()) {
    onStep(step, i, steps.length);
    // The spares are only for when the color before couldn't be read.
    if (step.isSpare && !problem) continue;
    ({ problem } = await read(step));
    if (problem && step.isNeeded) throw new AimError("unreadable", { problem });
  }

  await rig.read(WHITE, neutral, null);
  const last = mean(rig.frames.map((frame) => ratio(frame.reference)));
  if (Math.abs(last - start) > TOLERANCE) {
    throw new AimError("drifted", { change: last - start });
  }

  for (const [key, frames] of profile.frames) {
    profile.frames.set(key, frames.map((frame) => ({ ...frame.reference })));
  }
  profile.isComplete = true;
}

/**
 * Simulated lights and a simulated phone camera, with everything that ruins naive
 * measurements: auto-exposure, auto white balance, channel crosstalk, a tone curve,
 * clipping, noise, 8 bit rounding, and lights that are slow and don't respond linearly.
 *
 * Also used by harness.html, to show the panel without any hardware.
 */

import { readPatch } from "../../custom_components/lightener/frontend/measure.js";

/** A small repeatable random generator (mulberry32). */
export function createRandom(seed = 1) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The light of a black body at the wavelengths the channels of a camera see. */
export function blackBody(kelvin) {
  const rgb = [600, 540, 455].map(
    (nm) => (560 / nm) ** 5 / (Math.exp(1.4388e7 / (nm * kelvin)) - 1),
  );
  const sum = rgb[0] + rgb[1] + rgb[2];
  return rgb.map((v) => v / sum);
}

/** What each LED looks like to the sensor: it leaks into the other channels. */
export const PRIMARIES = [
  [0.9, 0.06, 0.01],
  [0.1, 0.8, 0.09],
  [0.02, 0.08, 0.95],
];

export class SimulatedLight {
  constructor({
    range = [2000, 6500],
    /** What color temperature the light really shows. */
    kelvin = (requested) => requested,
    /** More than 1 is greener than it should be. */
    green = 1,
    /** The strength of each LED. */
    gains = [1, 1, 1],
    gamma = 2.2,
    primaries = PRIMARIES,
    latency = 300,
    fade = 200,
    /** Lights that use hue and saturation don't know about dark colors. */
    keepsIntensity = true,
  } = {}) {
    Object.assign(this, {
      range, kelvin, green, gains, gamma, primaries, latency, fade, keepsIntensity,
    });
    this.from = this.to = [0, 0, 0];
    this.changedAt = -Infinity;
    this.commands = [];
  }

  /** The light of each camera channel for a command, once the light has settled. */
  emitted({ on, brightness = 255, kelvin, rgb }) {
    if (!on) return [0, 0, 0];
    const level = (brightness / 255) ** this.gamma;
    if (kelvin !== undefined) {
      const [low, high] = this.range;
      const light = blackBody(this.kelvin(Math.max(low, Math.min(high, kelvin))));
      return light.map((v, c) => v * level * (c === 1 ? this.green : 1));
    }
    if (!this.keepsIntensity) {
      const maximum = Math.max(...rgb) || 1;
      rgb = rgb.map((v) => (v * 255) / maximum);
    }
    return [0, 1, 2].map(
      (c) =>
        level *
        rgb.reduce(
          (sum, value, led) =>
            sum +
            (value / 255) ** this.gamma * this.gains[led] * this.primaries[led][c],
          0,
        ),
    );
  }

  send(command, now) {
    this.commands.push(command);
    this.from = this.at(now);
    this.to = this.emitted(command);
    this.changedAt = now + this.latency;
  }

  at(now) {
    const share = this.fade
      ? Math.max(0, Math.min(1, (now - this.changedAt) / this.fade))
      : Number(now >= this.changedAt);
    return this.from.map((v, c) => v + (this.to[c] - v) * share);
  }
}

export class SimulatedCamera {
  constructor({
    reference,
    target,
    random = createRandom(),
    /** How much light reaches the camera from each patch. */
    geometry = { reference: 1, target: 0.6 },
    /** How much of the light of one patch lands on the other one. */
    spill = 0.04,
    ambient = 0.002,
    noise = 0.012,
    autoExposure = true,
    autoWhiteBalance = true,
    /** Whether exposure compensation can be changed, as on Android. */
    canDarken = false,
    /** Brightness the camera aims for. The higher, the more it clips. */
    metering = 0.16,
    maxGain = 400,
    /** More than 0 adds contrast, as phones do. */
    contrast = 0.25,
    frameTime = 80,
    size = 24,
    /** How much of the picture is lit when there is only one light in it. */
    coverage = 0.6,
    /** What happens when asked to lock the white balance: true, false or "ignored". */
    lockable = true,
    /** The color of the light that each place has besides the one of its lamp. */
    places = { reference: [1, 1, 1], target: [1, 1, 1] },
  }) {
    Object.assign(this, {
      lights: { reference, target }, random, geometry, spill, ambient, noise,
      autoExposure, autoWhiteBalance, metering, maxGain, contrast, frameTime, size,
      lockable, places, coverage,
    });
    /** The only light in the picture, or null if both are. */
    this.visiting = null;
    this.time = 0;
    this.exposure = 1;
    this.whiteBalance = [1, 1, 1];
    this.compensation = 1;
    if (!canDarken) this.darken = undefined;
  }

  darken() {
    if (this.compensation < 0.2) return false;
    this.compensation /= 2;
    return true;
  }

  async lock() {
    if (this.lockable === true) this.autoWhiteBalance = false;
    return Boolean(this.lockable);
  }

  async unlock() {
    this.autoWhiteBalance = true;
  }

  /** The light that reaches the sensor from each patch. */
  scene(now = this.time) {
    if (this.visiting) {
      const role = this.visiting;
      const room = this.places[role].map((v) => v * this.ambient);
      const light = this.lights[role].at(now);
      return { [role]: light.map((v, c) => v * this.geometry[role] + room[c]) };
    }
    const lights = Object.fromEntries(
      Object.entries(this.lights).map(([role, light]) => [
        role,
        light.at(now).map((v) => v * this.geometry[role]),
      ]),
    );
    const patch = (own, other) =>
      own.map((v, c) => v + other[c] * this.spill + this.ambient);
    return {
      reference: patch(lights.reference, lights.target),
      target: patch(lights.target, lights.reference),
    };
  }

  adapt(scene) {
    // The patches cover part of the frame, and the rest of the wall is darker. A single
    // light can fill more of it.
    const share = this.visiting ? this.coverage : 0.3;
    const average = [0, 1, 2].map(
      (c) => Object.values(scene).reduce((sum, patch) => sum + share * patch[c], this.ambient),
    );
    const [wr, wg, wb] = this.whiteBalance;
    const luma = 0.21 * average[0] * wr + 0.72 * average[1] * wg + 0.07 * average[2] * wb;

    if (this.autoExposure) {
      const goal = Math.min(this.maxGain, (this.metering * this.compensation) / luma);
      this.exposure *= (goal / this.exposure) ** 0.35;
    }
    if (this.autoWhiteBalance) {
      this.whiteBalance = this.whiteBalance.map((gain, c) => {
        const goal = Math.max(0.5, Math.min(2.2, average[1] / average[c]));
        return gain * (goal / gain) ** 0.1;
      });
    }
  }

  /** The 8 bit value of a channel, without noise. */
  develop(light, channel) {
    return Math.max(0, light * this.exposure * this.whiteBalance[channel]);
  }

  encode(linear) {
    const v = Math.max(0, Math.min(1, linear));
    const gamma = v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
    const curved = gamma + this.contrast * gamma * (1 - gamma) * (gamma - 0.5);
    return Math.round(255 * Math.max(0, Math.min(1, curved)));
  }

  gaussian() {
    return (
      Math.sqrt(-2 * Math.log(1 - this.random())) *
      Math.cos(2 * Math.PI * this.random())
    );
  }

  photograph(light) {
    const { size } = this;
    const pixels = new Uint8ClampedArray(size * size * 4);
    const clean = light.map((v, c) => this.develop(v, c));
    for (let i = 0; i < size * size; i++) {
      for (let c = 0; c < 3; c++) {
        const sigma = this.noise * Math.sqrt(clean[c] + 0.02);
        pixels[i * 4 + c] = this.encode(clean[c] + sigma * this.gaussian());
      }
      pixels[i * 4 + 3] = 255;
    }
    return readPatch(pixels, size);
  }

  async next() {
    this.time += this.frameTime;
    const scene = this.scene();
    this.adapt(scene);
    return Object.fromEntries(
      Object.entries(scene).map(([role, light]) => [role, this.photograph(light)]),
    );
  }
}

/** What Rig needs to run against a simulation. */
export function connect(camera) {
  return {
    camera,
    send: async (role, command) => camera.lights[role].send(command, camera.time),
    sleep: async (ms) => {
      // The camera keeps adapting meanwhile.
      const end = camera.time + ms;
      while (camera.time < end) {
        camera.time = Math.min(end, camera.time + camera.frameTime);
        camera.adapt(camera.scene());
      }
    },
    now: () => camera.time,
  };
}

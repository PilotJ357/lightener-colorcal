import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  applyKelvin,
  applyRgb,
  mismatch,
  readPatch,
  solve,
  summarize,
  TO_LINEAR,
  toSrgb,
} from "../../custom_components/lightener/frontend/measure.js";

const close = (actual, expected, tolerance) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`);

test("curves give the same result as the integration", () => {
  const cases = JSON.parse(readFileSync(new URL("curves.json", import.meta.url)));
  for (const { calibration, kelvin, rgb, expected } of cases) {
    const actual = rgb ? applyRgb(calibration, rgb) : applyKelvin(calibration, kelvin);
    assert.deepEqual(actual, expected, JSON.stringify({ calibration, kelvin, rgb }));
  }
});

test("sRGB conversion is reversible", () => {
  for (const value of [0, 5, 10, 11, 128, 255]) {
    close(toSrgb(TO_LINEAR[value]), value, 1e-6);
  }
});

test("exposure and white balance cancel out", () => {
  const reference = [0.4, 0.3, 0.1];
  const target = [0.2, 0.2, 0.08];
  const develop = (rgb) => rgb.map((v, c) => v * 1.7 * [1.4, 1, 0.6][c]);
  close(
    mismatch(develop(reference), develop(target), [2, 0]),
    mismatch(reference, target, [2, 0]),
    1e-12,
  );
});

test("a patch is the circle inside of the square, in linear light", () => {
  const size = 20;
  const pixels = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const isCorner =
      Math.hypot((i % size) - 9.5, Math.floor(i / size) - 9.5) > 10.5;
    pixels.set(isCorner ? [255, 255, 255, 255] : [128, 64, 255, 255], i * 4);
  }
  const { rgb, clipped } = readPatch(pixels, size);
  close(rgb[0], TO_LINEAR[128], 1e-9);
  close(rgb[1], TO_LINEAR[64], 1e-9);
  assert.deepEqual(clipped, [0, 0, 1]);
});

const patch = (rgb, clipped = [0, 0, 0]) => ({ rgb, clipped });

test("untrustworthy readings have a problem and no error", () => {
  const good = { reference: patch([0.5, 0.4, 0.3]), target: patch([0.5, 0.4, 0.3]) };
  assert.equal(summarize([good, good], [0, 1]).error, 0);

  const clipped = { ...good, target: patch([0.99, 0.4, 0.3], [0.5, 0, 0]) };
  assert.deepEqual(summarize([clipped, clipped], [0, 1]).problem, {
    kind: "clipped", role: "target", channel: 0,
  });
  assert.equal(summarize([clipped, clipped], [0, 1]).error, null);
  // Clipping matters only in the channels that are compared.
  assert.equal(summarize([clipped, clipped], [2, 1]).problem, null);

  const dark = { ...good, reference: patch([0.5, 0.4, 0.001]) };
  assert.deepEqual(summarize([dark, dark], [2, 1]).problem, {
    kind: "dark", role: "reference", channel: 2,
  });
});

const reader = (error) => async (value) => ({ error: error(value), problem: null });
const options = { low: 1, high: 255, toU: Math.log, fromU: Math.exp, slope: 1.5 };

test("solve finds the value for any gamma", async () => {
  for (const gamma of [0.8, 1, 2.2, 2.8]) {
    for (const answer of [20, 90, 170, 254]) {
      const result = await solve({
        ...options, start: 255, read: reader((v) => gamma * Math.log(v / answer)),
      });
      assert.ok(["matched", "closest"].includes(result.status), result.status);
      close(result.value, answer, Math.max(1, answer * 0.03));
      assert.ok(result.readings.length <= 6, `${result.readings.length} readings`);
    }
  }
});

test("solve tells when the match is out of range", async () => {
  const result = await solve({
    ...options, start: 200, read: reader((v) => 2 * Math.log(v / 300)),
  });
  assert.equal(result.status, "range");
  assert.equal(result.value, 255);
  close(result.after, 2 * Math.log(255 / 300), 1e-9);
});

test("solve tells when the light ignores what it is sent", async () => {
  const result = await solve({ ...options, start: 100, read: reader(() => 0.5) });
  assert.equal(result.status, "unresponsive");
});

test("solve accepts the closest step of a coarse light, but not a bad one", async () => {
  const coarse = (step) => reader((v) => Math.log((Math.ceil(v / step) * step) / 101));
  const fine = await solve({ ...options, start: 200, read: coarse(3) });
  assert.ok(["matched", "closest"].includes(fine.status));
  assert.ok(Math.abs(fine.after) < 0.04);

  const bad = await solve({ ...options, start: 200, read: coarse(60) });
  assert.ok(["unstable", "unresponsive"].includes(bad.status), bad.status);
});

test("solve stops at the first reading with a problem", async () => {
  const result = await solve({
    ...options, start: 100, read: async () => ({ error: null, problem: { kind: "dark" } }),
  });
  assert.equal(result.status, "dark");
  assert.equal(result.readings.length, 1);
});

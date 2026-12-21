import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AimError,
  buildCalibration,
  calibrate,
  isUsable,
  plannedKelvins,
} from "../../custom_components/lightener/frontend/calibrate.js";
import { findSingleLens } from "../../custom_components/lightener/frontend/camera.js";
import { describeAimError } from "../../custom_components/lightener/frontend/report.js";
import { applyKelvin, applyRgb } from "../../custom_components/lightener/frontend/measure.js";
import {
  measureReference,
  Profile,
  VisitRig,
} from "../../custom_components/lightener/frontend/visits.js";
import { connect, createRandom, SimulatedCamera, SimulatedLight } from "./simulator.js";

const mired = (kelvin) => 1e6 / kelvin;
const WRONG = {
  kelvin: (k) => 1e6 / (mired(k) * 0.9 + 10), green: 0.93, gains: [0.7, 1, 1.3],
};

/** Read the reference, walk to each target and calibrate it. */
async function walk({ reference = {}, targets = [WRONG], camera = {}, seed = 1, ...plan } = {}) {
  const lamp = new SimulatedLight(reference);
  const simulated = new SimulatedCamera({
    reference: lamp, target: new SimulatedLight(), random: createRandom(seed), ...camera,
  });
  const describe = (light) => ({ color: true, kelvin: light.range, calibration: {} });
  const referenceInfo = describe(lamp);
  const wanted = { kelvins: plannedKelvins(referenceInfo), color: true, ...plan };
  const profile = new Profile(wanted);
  const rigFor = (role, light) =>
    new VisitRig({ ...connect(simulated), role, range: light.range, profile });

  simulated.visiting = "reference";
  await measureReference(rigFor("reference", lamp));

  const visits = [];
  for (const options of targets) {
    const target = new SimulatedLight(options);
    simulated.lights.target = target;
    simulated.visiting = "target";
    // It was on already while the rings were being placed.
    const rig = rigFor("target", target);
    await rig.set("target", { kelvin: 4000 });
    await rig.wait(5000);
    const results = await calibrate(rig, {
      reference: referenceInfo,
      target: describe(target),
      ...wanted,
      results: { steps: new Map(), full: null },
    });
    visits.push({ reference: lamp, target, results, calibration: buildCalibration(results) });
  }
  return visits;
}

const COLORS = [
  [255, 128, 0], [255, 64, 0], [128, 255, 0], [0, 255, 128], [0, 128, 255],
  [128, 0, 255], [255, 0, 128], [255, 200, 100], [90, 160, 255], [255, 255, 255],
];

const worstColor = ({ reference, target, calibration }) =>
  Math.max(
    ...COLORS.map((rgb) => {
      const a = reference.emitted({ on: true, rgb });
      const b = target.emitted({ on: true, rgb: applyRgb(calibration, rgb) });
      const ratios = a.map((v, c) => Math.log(b[c] / v));
      return Math.max(...ratios) - Math.min(...ratios);
    }),
  );

const worstKelvin = ({ reference, target, results, calibration }) =>
  Math.max(
    ...[...results.steps.values()]
      .filter((step) => step.kind === "kelvin" && isUsable(step))
      .map(({ asked }) =>
        Math.abs(
          mired(target.kelvin(applyKelvin(calibration, asked))) - mired(reference.kelvin(asked)),
        ),
      ),
  );

for (const [name, setup] of Object.entries({
  "a typical phone": {},
  "a phone that overexposes": { camera: { metering: 0.24, canDarken: true } },
  "a dark picture": { camera: { metering: 0.06 } },
  "strong contrast": { camera: { contrast: 0.6 } },
  "a noisy camera": { camera: { noise: 0.04 } },
  "a target which is much closer": { camera: { geometry: { reference: 0.5, target: 1.6 } } },
  "slow lights": { targets: [{ ...WRONG, latency: 2500, fade: 1500 }] },
  "lights with different gammas": { reference: { gamma: 1.8 }, targets: [{ ...WRONG, gamma: 2.6 }] },
  "rooms with light of other colors": {
    targets: [{ ...WRONG, range: [1800, 6500] }],
    camera: { places: { reference: [1.6, 1, 0.5], target: [0.5, 1, 1.6] } },
  },
})) {
  test(`one light at a time, with ${name}`, async () => {
    const [visit] = await walk(setup);
    for (const step of visit.results.steps.values()) {
      assert.ok(isUsable(step) || step.status === "agrees", `${step.key} ${step.status} ${step.after}`);
    }
    assert.equal(visit.results.steps.size, 7 + 2 + 9 + 2);
    const kelvin = worstKelvin(visit);
    const color = worstColor(visit);
    if (process.env.SHOW) console.log(name, kelvin.toFixed(1), color.toFixed(3));
    assert.ok(kelvin < 8, `${kelvin} mireds off`);
    assert.ok(color < 0.12, `color off by ${color}`);
  });
}

test("random lights, one at a time", async () => {
  const random = createRandom(11);
  const between = (low, high) => low + random() * (high - low);
  const randomLight = () => {
    const [scale, shift] = [between(0.9, 1.1), between(-15, 15)];
    return {
      kelvin: (k) => 1e6 / (mired(k) * scale + shift),
      range: [1600, 9000],
      green: between(0.9, 1.1),
      gains: [between(0.6, 1.4), between(0.6, 1.4), between(0.6, 1.4)],
      // Straight lines between the points don't fit lights that differ more than this.
      gamma: between(1.6, 2.6),
      latency: between(50, 900),
    };
  };
  for (let seed = 1; seed <= 12; seed++) {
    const [visit] = await walk({
      seed,
      reference: randomLight(),
      targets: [randomLight()],
      kelvins: [2700, 4000, 6500],
      camera: { geometry: { reference: between(0.4, 1.5), target: between(0.4, 1.5) } },
    });
    const [kelvin, color] = [worstKelvin(visit), worstColor(visit)];
    if (process.env.SHOW) console.log(`random ${seed}`, kelvin.toFixed(1), color.toFixed(3));
    assert.ok(kelvin < 8, `seed ${seed}: ${kelvin}`);
    assert.ok(color < 0.14, `seed ${seed}: ${color}`);
  }
});

test("the same reference works for several targets", async () => {
  const targets = [WRONG, {}, { kelvin: (k) => 1e6 / (mired(k) * 1.08), gains: [1.3, 1, 0.8] }];
  for (const visit of await walk({ targets })) {
    assert.ok(worstKelvin(visit) < 8);
    assert.ok(worstColor(visit) < 0.12);
  }
});

const fails = (options, check) =>
  assert.rejects(walk(options), (error) => {
    assert.ok(error instanceof AimError, String(error.stack));
    check(error);
    return true;
  });

test("a phone that can't lock its white balance is refused", () =>
  fails({ camera: { lockable: false } }, ({ kind }) => assert.equal(kind, "no-lock")));

test("a phone that only says it locked its white balance is caught", () =>
  fails({ camera: { lockable: "ignored" } }, (error) => {
    assert.equal(error.kind, "not-locked");
    assert.doesNotMatch(JSON.stringify(describeAimError(error)), /NaN|undefined/);
  }));

test("cameras that change of lens are avoided", () => {
  const devices = ["Front Camera", "Back Dual Wide Camera", "Back Ultra Wide Camera", "Back Camera"]
    .map((label, i) => ({ label, deviceId: String(i) }));
  assert.equal(findSingleLens(devices, "1").deviceId, "3");
  assert.equal(findSingleLens(devices, "3"), undefined);
  assert.equal(findSingleLens(devices.slice(0, 2), "1"), undefined);
  assert.equal(findSingleLens([{ label: "camera2 0, facing back", deviceId: "0" }], "0"), undefined);
});

test("a white balance that changes later is caught", async () => {
  const lamp = new SimulatedLight();
  const camera = new SimulatedCamera({ reference: lamp, target: lamp, random: createRandom() });
  camera.visiting = "reference";
  const rig = new VisitRig({
    ...connect(camera),
    role: "reference",
    range: lamp.range,
    profile: new Profile({ kelvins: [2700, 4000, 5000], color: false }),
  });
  await assert.rejects(
    measureReference(rig, {
      onStep: (_step, i) => {
        if (i === 2) camera.whiteBalance = camera.whiteBalance.map((v, c) => v * [1.04, 1, 1][c]);
      },
    }),
    { kind: "drifted" },
  );
  assert.equal(rig.profile.isComplete, false);
});

test("a ring that is not on its light is caught", () =>
  fails({ camera: { geometry: { reference: 0.0001, target: 1 } } }, ({ kind, role }) => {
    assert.equal(kind, "not-on-light");
    assert.equal(role, "reference");
  }));

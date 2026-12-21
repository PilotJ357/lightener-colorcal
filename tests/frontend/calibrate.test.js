import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildCalibration,
  calibrate,
  capabilities,
  findCalibration,
  findReversals,
  isUsable,
  plannedKelvins,
  planSteps,
  Rig,
} from "../../custom_components/lightener/frontend/calibrate.js";
import { applyKelvin, applyRgb } from "../../custom_components/lightener/frontend/measure.js";
import {
  connect,
  createRandom,
  PRIMARIES,
  SimulatedCamera,
  SimulatedLight,
} from "./simulator.js";

const mired = (kelvin) => 1e6 / kelvin;

/** Run a calibration against simulated hardware. */
function simulate({
  reference = {}, target = {}, camera = {}, saved = {}, referenceSaved = {}, seed = 1, ...plan
} = {}) {
  const lights = {
    reference: new SimulatedLight(reference),
    target: new SimulatedLight(target),
  };
  const simulated = new SimulatedCamera({
    ...lights, random: createRandom(seed), ...camera,
  });
  const controller = new AbortController();
  const rig = new Rig({
    ...connect(simulated),
    signal: controller.signal,
    referenceCalibration: referenceSaved,
  });
  const describe = (light, calibration) => ({
    color: true, kelvin: light.range, calibration,
  });
  const referenceInfo = describe(lights.reference, referenceSaved);
  const results = { steps: new Map(), full: null };

  return {
    ...lights,
    rig,
    controller,
    camera: simulated,
    results,
    run: (more = {}) =>
      calibrate(rig, {
        reference: referenceInfo,
        target: describe(lights.target, saved),
        kelvins: plannedKelvins(referenceInfo),
        color: true,
        results,
        ...plan,
        ...more,
      }),
  };
}

const COLORS = [
  [255, 128, 0], [255, 64, 0], [128, 255, 0], [0, 255, 128], [0, 128, 255],
  [128, 0, 255], [255, 0, 128], [255, 200, 100], [90, 160, 255], [255, 255, 255],
];

/** The worst difference in color between what both lights really emit, as a logarithm. */
function worstColor({ reference, target }, calibration, referenceCalibration) {
  return Math.max(
    ...COLORS.map((rgb) => {
      const a = reference.emitted({ on: true, rgb: applyRgb(referenceCalibration, rgb) });
      const b = target.emitted({ on: true, rgb: applyRgb(calibration, rgb) });
      const ratios = a.map((v, c) => Math.log(b[c] / v));
      return Math.max(...ratios) - Math.min(...ratios);
    }),
  );
}

/** The worst difference, in mireds, between the color temperatures both lights show. */
function worstKelvin({ reference, target, results }, calibration, referenceCalibration) {
  return Math.max(
    ...[...results.steps.values()]
      .filter((step) => step.kind === "kelvin" && isUsable(step))
      .map(({ asked }) =>
        Math.abs(
          mired(target.kelvin(applyKelvin(calibration, asked))) -
            mired(reference.kelvin(applyKelvin(referenceCalibration, asked))),
        ),
      ),
  );
}

const WRONG = {
  kelvin: (k) => 1e6 / (mired(k) * 0.9 + 10), green: 0.93, gains: [0.7, 1, 1.3],
};

for (const [name, setup] of Object.entries({
  "a typical phone": {},
  "a phone that overexposes": { camera: { metering: 0.24, canDarken: true } },
  "a dark picture": { camera: { metering: 0.06 } },
  "strong contrast": { camera: { contrast: 0.6 } },
  "a noisy camera": { camera: { noise: 0.04 } },
  "some light in the room": { camera: { ambient: 0.008 } },
  "lights that overlap a bit": { camera: { spill: 0.12 } },
  "a target which is much closer": { camera: { geometry: { reference: 0.5, target: 1.6 } } },
  "slow lights": { target: { latency: 2500, fade: 1500 } },
  "lights without gamma": { reference: { gamma: 1 }, target: { gamma: 1 } },
  "lights with different gammas": { reference: { gamma: 1.8 }, target: { gamma: 2.6 } },
  "hue and saturation lights": {
    reference: { keepsIntensity: false }, target: { keepsIntensity: false },
  },
})) {
  test(`corrects a wrong light with ${name}`, async () => {
    const simulation = simulate({ ...setup, target: { ...WRONG, ...setup.target } });
    const results = await simulation.run();
    const calibration = buildCalibration(results);

    for (const step of results.steps.values()) {
      assert.ok(isUsable(step) || step.status === "agrees", `${step.key} ${step.status}`);
      assert.ok(Math.abs(step.after) < 0.08, `${step.key} ${step.after}`);
    }
    assert.equal(results.steps.size, 7 + 2 + 9 + 2);
    assert.deepEqual(findReversals(calibration), []);

    assert.ok(worstKelvin(simulation, {}) > 30);
    const kelvin = worstKelvin(simulation, calibration);
    assert.ok(kelvin < 8, `${kelvin} mireds off`);

    assert.ok(worstColor(simulation, {}) > 0.5);
    const color = worstColor(simulation, calibration);
    assert.ok(color < 0.1, `color off by ${color}`);
  });
}

test("corrects random lights", async () => {
  const random = createRandom(7);
  const between = (low, high) => low + random() * (high - low);
  for (let seed = 1; seed <= 12; seed++) {
    const randomLight = () => {
      const [scale, shift] = [between(0.9, 1.1), between(-15, 15)];
      return {
        kelvin: (k) => 1e6 / (mired(k) * scale + shift),
        range: [1600, 9000],
        green: between(0.9, 1.1),
        gains: [between(0.6, 1.4), between(0.6, 1.4), between(0.6, 1.4)],
        gamma: between(1, 2.6),
        latency: between(50, 900),
      };
    };
    const simulation = simulate({
      seed, reference: randomLight(), target: randomLight(), kelvins: [2700, 4000, 6500],
    });
    const calibration = buildCalibration(await simulation.run());
    assert.ok(worstKelvin(simulation, calibration) < 8, `seed ${seed}`);
    const color = worstColor(simulation, calibration);
    assert.ok(color < 0.12, `seed ${seed}: ${color}`);
  }
});

test("a light that is already right stays about the same", async () => {
  const { run } = simulate();
  const { color_temp: kelvin, rgb } = buildCalibration(await run());
  for (const [asked, sent] of Object.entries(kelvin)) {
    assert.ok(Math.abs(mired(asked) - mired(sent)) < 6, `${asked}: ${sent}`);
  }
  for (const curve of Object.values(rgb)) {
    for (const [asked, sent] of Object.entries(curve)) {
      assert.ok(Math.abs(asked - sent) <= 5, `${asked}: ${sent}`);
    }
  }
});

test("the calibration of the reference light is taken into account", async () => {
  const referenceSaved = {
    color_temp: { 2700: "3000", 6500: "6000" }, rgb: { r: { 255: "180" } },
  };
  const simulation = simulate({ referenceSaved });
  const calibration = buildCalibration(await simulation.run());
  assert.ok(worstKelvin(simulation, calibration, referenceSaved) < 8);
  assert.ok(worstColor(simulation, calibration, referenceSaved) < 0.1);
});

test("a light corrected by another Lightener counts as calibrated", () => {
  const [mine, other] = [{ color_temp: { 2700: "2550" } }, { color_temp: { 2700: "2900" } }];
  const group = (entry_id, lights) => ({
    entry_id,
    lights: Object.entries(lights).map(([entity_id, color_calibration]) => ({ entity_id, color_calibration })),
  });
  const groups = [
    group("empty", { "light.a": {} }), group("one", { "light.a": other }),
    group("two", { "light.a": mine, "light.b": {} }), group("three", { "light.c": {} }),
  ];
  assert.deepEqual(findCalibration(groups, "two", "light.a"), mine);
  assert.deepEqual(findCalibration(groups, "three", "light.a"), other);
  // Its own Lightener shows it as it is.
  assert.deepEqual(findCalibration(groups, "empty", "light.a"), {});
  assert.deepEqual(findCalibration(groups, "three", "light.b"), {});
  assert.deepEqual(findCalibration(groups, "three", "light.unknown"), {});
});

test("measuring again starts from the saved calibration", async () => {
  const first = simulate({ target: WRONG });
  const saved = buildCalibration(await first.run());
  const second = simulate({ target: WRONG, saved, seed: 2 });
  const results = await second.run();
  for (const step of results.steps.values()) {
    if (step.before !== null) assert.ok(Math.abs(step.before) < 0.05, step.key);
  }
});

test("a calibration that is no longer right doesn't leave the light dim", async () => {
  const saved = { rgb: { r: { 255: "255" }, g: { 255: "150" }, b: { 255: "120" } } };
  const { full } = await simulate({ saved, kelvins: [] }).run();
  for (const value of full) assert.ok(value > 248, String(full));
});

test("a match beyond the range of the light is reported, not pinned", async () => {
  const { run } = simulate({
    target: { range: [2900, 5200] }, color: false, kelvins: [2700, 4000, 6500],
  });
  const results = await run();
  const step = (kelvin) => results.steps.get(`kelvin-${kelvin}`);
  assert.equal(step(2700).status, "range");
  assert.equal(step(2700).limit, 2900);
  assert.ok(step(2700).after > 0.02);
  assert.equal(step(6500).limit, 5200);
  assert.ok(step(6500).after < -0.02);
  assert.deepEqual(Object.keys(buildCalibration(results).color_temp), ["4000"]);
});

test("a tint that Kelvin can't correct is reported", async () => {
  const { run } = simulate({ target: { green: 0.8 }, color: false, kelvins: [4000] });
  const step = (await run()).steps.get("kelvin-4000");
  assert.ok(step.tint < -0.15 && step.tint > -0.3, String(step.tint));
});

test("lights with different LEDs are caught by the check colors", async () => {
  const primaries = [PRIMARIES[0], PRIMARIES[1], [0.3, 0.08, 0.7]];
  const { run } = simulate({ target: { primaries }, kelvins: [] });
  assert.equal((await run()).steps.get("check-pink").status, "disagrees");
});

test("hopeless pictures are refused with a reason", async () => {
  const kinds = {
    swapped: {
      create: (simulation) => {
        const next = simulation.camera.next.bind(simulation.camera);
        simulation.camera.next = async () => {
          const frame = await next();
          return { reference: frame.target, target: frame.reference };
        };
      },
    },
    "not-on-light": {
      create: (simulation) => {
        const next = simulation.camera.next.bind(simulation.camera);
        simulation.camera.next = async () => {
          const frame = await next();
          return { ...frame, target: frame.reference };
        };
      },
    },
    overlap: { camera: { spill: 0.5 } },
    unreadable: { camera: { metering: 2 } },
  };
  for (const [kind, { create, ...setup }] of Object.entries(kinds)) {
    const simulation = simulate(setup);
    create?.(simulation);
    await assert.rejects(simulation.run(), (error) => {
      assert.equal(error.kind, kind);
      return true;
    });
    assert.equal(simulation.results.steps.size, 0);
  }
});

test("stopping keeps what was measured and sends nothing else", async () => {
  const simulation = simulate({ target: WRONG });
  const { controller, results, target } = simulation;
  let sent;
  await assert.rejects(
    simulation.run({
      onStep: (step) => {
        if (step.key === "kelvin-3500") {
          controller.abort();
          sent = target.commands.length;
        }
      },
    }),
    { name: "AbortError" },
  );
  assert.equal(target.commands.length, sent);
  assert.deepEqual([...results.steps.keys()], ["kelvin-2200", "kelvin-2700", "kelvin-3000"]);
  assert.equal(buildCalibration(results).rgb, undefined);
});

test("a single step can be measured again", async () => {
  const simulation = simulate({ target: WRONG, kelvins: [2700, 4000] });
  const results = await simulation.run();
  const before = new Map(results.steps);

  const changed = async (only) => {
    const steps = [];
    await simulation.run({ only, onStep: (step) => step.status && steps.push(step.key) });
    return steps;
  };
  assert.deepEqual(await changed("kelvin-4000"), ["kelvin-4000"]);
  assert.equal(results.steps.get("kelvin-2700"), before.get("kelvin-2700"));
  assert.deepEqual(await changed("level-1-128"), [
    "level-1-128", "check-pink", "check-mint",
  ]);
  // Everything else depends on the colors at full strength.
  assert.equal((await changed("full-0")).filter((key) => key.startsWith("level")).length, 9);
  assert.equal(results.steps.size, before.size);
});

test("the plan lists the steps in the order they are measured", async () => {
  const plan = { kelvins: [2700, 4000], color: true };
  const keys = [];
  await simulate(plan).run({ onStep: (step) => step.status && keys.push(step.key) });
  assert.deepEqual([...new Set(keys)], planSteps(plan).map((step) => step.key));
});

test("what a light can do comes from its state", () => {
  const state = (attributes) => capabilities({ state: "on", attributes });
  assert.deepEqual(
    state({
      supported_color_modes: ["color_temp", "xy"],
      min_color_temp_kelvin: 2202,
      max_color_temp_kelvin: 6535,
    }),
    { available: true, color: true, kelvin: [2202, 6535] },
  );
  // Home Assistant shows color temperatures with the colors of the light.
  assert.deepEqual(state({ supported_color_modes: ["rgb"] }).kelvin, [1800, 12000]);
  assert.equal(state({ supported_color_modes: ["brightness"] }).kelvin, null);
  assert.equal(capabilities(undefined).available, false);
  assert.equal(capabilities({ state: "unavailable", attributes: {} }).available, false);
});

test("curves that go backwards are found", () => {
  assert.deepEqual(
    findReversals({ color_temp: { 2700: "2600", 10000: "9000" }, rgb: { r: { 64: "90", 128: "80", 255: "255" } } }),
    [{ name: "Red", input: 128 }],
  );
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { Rig } from "../../custom_components/lightener/frontend/calibrate.js";
import { describeAimError } from "../../custom_components/lightener/frontend/report.js";
import { Watch } from "../../custom_components/lightener/frontend/watch.js";
import { connect, createRandom, SimulatedCamera, SimulatedLight } from "./simulator.js";

const states = (a, b) => ({ "light.a": { state: a }, "light.b": { state: b } });

test("a light that comes back on is noticed, even if it goes off again", () => {
  const watch = new Watch();
  watch.start(["light.a", "light.gone"]);
  // Home Assistant may not know yet that it is off.
  watch.update(states("on", "on"));
  watch.update(states("off", "on"));
  watch.check();

  watch.update(states("on", "on"));
  watch.update(states("off", "on"));
  assert.throws(() => watch.check(), { kind: "disturbed", lights: ["light.a"] });

  watch.start(["light.a"]);
  watch.check();
});

test("a measurement stops when a light comes back on", async () => {
  const camera = new SimulatedCamera({
    reference: new SimulatedLight(), target: new SimulatedLight(), random: createRandom(1),
  });
  const watch = new Watch();
  const rig = new Rig({ ...connect(camera), check: () => watch.check() });
  watch.start(["light.a"]);
  watch.update(states("off"));
  const white = { kelvin: 4000 };
  assert.equal((await rig.read([2, 0], white, white)).problem, null);

  watch.update(states("on"));
  await assert.rejects(rig.read([2, 0], white, white), { kind: "disturbed" });
});

test("the light to blame is named", () => {
  const { title } = describeAimError({ kind: "disturbed", lights: ["Cat tree"] });
  assert.equal(title, "Something else turned on Cat tree");
});

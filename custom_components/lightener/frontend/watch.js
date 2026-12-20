/** Notices the lights that something else turns on while they have to stay off. */

import { AimError } from "./calibrate.js";

export class Watch {
  constructor() {
    this.start([]);
  }

  /** Watch these lights from now on. The ones still on count once they were off. */
  start(entityIds) {
    this.entityIds = entityIds;
    this.off = new Set();
    this.disturbed = new Set();
  }

  /** Takes the states of Home Assistant, every time that they change. */
  update(states) {
    for (const id of this.entityIds) {
      if (states[id]?.state !== "on") this.off.add(id);
      else if (this.off.has(id)) this.disturbed.add(id);
    }
  }

  /** Throws an AimError if any of them was on again, even if it isn't anymore. */
  check() {
    if (this.disturbed.size) throw new AimError("disturbed", { lights: [...this.disturbed] });
  }
}

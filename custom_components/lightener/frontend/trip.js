/** A walk with the phone: the reference is read once, and then any number of targets. */

import { Camera } from "./camera.js";
import { h } from "./dom.js";
import { Profile } from "./visits.js";

/**
 * Keeps the camera open between lights, as closing it would lose its white balance, and
 * with it the meaning of what was read from the reference.
 */
export class Trip {
  constructor({ reference, kelvins, color }) {
    this.reference = reference;
    this.profile = new Profile({ kelvins, color });
    this.video = h("video", { playsinline: true, muted: true, "aria-hidden": "true" });
    this.video.muted = true;
    this.camera = new Camera(this.video);
    // Phones stop the camera of hidden pages, and may start it with another balance.
    this.onHidden = () => {
      if (document.hidden) this.end();
    };
    document.addEventListener("visibilitychange", this.onHidden);
  }

  /** Whether there are readings of the reference that can still be used. */
  get isReady() {
    return this.profile.isComplete && this.camera.isLive;
  }

  end() {
    document.removeEventListener("visibilitychange", this.onHidden);
    this.profile.isComplete = false;
    this.camera.close();
    this.wakeLock?.release().catch(() => {});
    this.wakeLock = null;
  }
}

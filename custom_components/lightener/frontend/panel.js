/**
 * The "Light calibration" panel of Home Assistant: makes one light look like another,
 * by measuring both with the camera of a phone.
 *
 * This file has the pages before and after a measurement. See bench.js for the one with
 * the camera, calibrate.js for the procedure and measure.js for the arithmetic.
 */

import { Bench, defaultMarker, defaultMarkers } from "./bench.js";
import {
  buildCalibration,
  capabilities,
  findCalibration,
  findReversals,
  isUsable,
  plannedKelvins,
  planSteps,
} from "./calibrate.js";
import { isCameraAvailable } from "./camera.js";
import { h, icon } from "./dom.js";
import { findDomain, stepRow } from "./report.js";
import { styles } from "./styles.js";
import { Trip } from "./trip.js";

const count = (number, word) => `${number} ${word}${number === 1 ? "" : "s"}`;
const countPoints = (curve) => Object.keys(curve || {}).length;

/** What is saved for a light, in words. */
function describeSaved({ color_temp: kelvin, rgb } = {}) {
  const parts = [];
  if (countPoints(kelvin)) parts.push(`whites at ${count(countPoints(kelvin), "point")}`);
  const points = Object.values(rgb || {}).reduce((sum, curve) => sum + countPoints(curve), 0);
  if (points) parts.push(`colors at ${count(points, "point")}`);
  return parts.join(" and ");
}

class LightenerCalibrationPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.menuButton = h(
      "button",
      {
        type: "button",
        "aria-label": "Open the sidebar",
        onclick: () =>
          this.dispatchEvent(new CustomEvent("hass-toggle-menu", { bubbles: true, composed: true })),
      },
      icon("menu"),
    );
    this.main = h("main");
    this.shadowRoot.append(
      h("style", {}, styles),
      h("header", {}, this.menuButton, h("h1", {}, "Light calibration")),
      this.main,
    );
    /** Whether the lights are measured one at a time, as they don't fit in a picture. */
    this.isApart = true;
    this.markers = defaultMarkers();
    this.marker = defaultMarker();
    this.measure = { kelvin: true, color: true };
  }

  set hass(hass) {
    const isFirst = !this._hass;
    this._hass = hass;
    this.updateMenuButton();
    this.bench?.update(hass);
    if (isFirst) this.load();
  }

  get hass() {
    return this._hass;
  }

  set narrow(narrow) {
    this._narrow = narrow;
    this.updateMenuButton();
  }

  updateMenuButton() {
    this.menuButton.hidden = !(
      this._narrow || this._hass?.dockedSidebar === "always_hidden"
    );
  }

  disconnectedCallback() {
    this.bench?.close();
    this.endTrip();
  }

  show(...children) {
    const page = h("div.page", {}, children);
    this.main.replaceChildren(page);
    this.main.scrollTop = 0;
    page.querySelector("h2")?.focus({ preventScroll: true });
  }

  /** Go back to a control that was replaced, for those who use a keyboard. */
  refocus(selector) {
    // On phones, focusing a list opens it again.
    if (window.matchMedia("(hover: none)").matches) return;
    this.shadowRoot.querySelector(selector).focus();
  }

  /** Whether what was read from this reference is still what the target has to look like. */
  isSameReference({ entity_id: entityId, calibration }) {
    if (entityId !== this.referenceId) return false;
    const current = this.describeLight(entityId).calibration;
    return JSON.stringify(current) === JSON.stringify(calibration);
  }

  endTrip() {
    this.trip?.end();
    this.trip = null;
  }

  /* Choosing the lights */

  async load() {
    try {
      this.groups = await this.hass.callWS({ type: "lightener/calibration/list" });
    } catch (error) {
      this.show(
        this.createNotice("bad", "The lights could not be loaded", error.message || String(error)),
        h("div", {}, h("button.secondary", { type: "button", onclick: () => this.load() }, "Try again")),
      );
      return;
    }
    if (!this.bench) this.showSetup();
  }

  describeLight(entityId) {
    const state = this.hass.states[entityId];
    return {
      entity_id: entityId,
      name: state?.attributes.friendly_name || entityId,
      calibration: findCalibration(this.groups, this.entryId, entityId),
      ...capabilities(state),
    };
  }

  /** All the lights that could be the reference, the ones of the same Lightener first. */
  findReferences() {
    const own = new Set(this.groups.map((group) => group.entity_id));
    const group = this.groups.find(({ entry_id: id }) => id === this.entryId);
    const siblings = group.lights.map((light) => light.entity_id);
    const isSuitable = (entityId) => {
      if (entityId === this.targetId || own.has(entityId)) return false;
      const light = this.describeLight(entityId);
      const members = this.hass.states[entityId]?.attributes.entity_id;
      return light.kelvin && !(Array.isArray(members) && members.includes(this.targetId));
    };
    const byName = (a, b) =>
      this.describeLight(a).name.localeCompare(this.describeLight(b).name);
    return {
      siblings: siblings.filter(isSuitable),
      others: Object.keys(this.hass.states)
        .filter((id) => id.startsWith("light.") && !siblings.includes(id) && isSuitable(id))
        .sort(byName),
    };
  }

  showSetup(notice = null) {
    this.bench = null;
    const targets = this.groups.flatMap((group) =>
      group.lights.map((light) => ({ group, entityId: light.entity_id })),
    );
    const canAdjust = ({ entityId }) => this.describeLight(entityId).kelvin;

    if (!targets.some(canAdjust)) {
      this.show(
        h("h2", { tabindex: "-1" }, "No light to calibrate"),
        h(
          "p.lead",
          {},
          targets.length
            ? "None of the lights in your Lightener devices can change its color or its white right now. Check that they are available."
            : "Calibrations are saved in a Lightener device, and there is none yet. Add one in Settings > Devices & services, then come back.",
        ),
      );
      return;
    }

    if (!targets.some((t) => t.entityId === this.targetId && t.group.entry_id === this.entryId)) {
      const first = targets.find(canAdjust);
      this.entryId = first.group.entry_id;
      this.targetId = first.entityId;
    }
    const references = this.findReferences();
    const all = [...references.siblings, ...references.others];
    if (!all.includes(this.referenceId)) [this.referenceId] = all;
    if (!this.trip?.isReady || !this.isSameReference(this.trip.reference)) this.endTrip();

    const targetSelect = h(
      "select",
      {
        onchange: () => {
          [this.entryId, this.targetId] = targetSelect.value.split("|");
          this.showSetup();
          this.refocus("#target");
        },
        id: "target",
      },
      this.groups.map((group) =>
        h(
          "optgroup",
          { label: group.name },
          group.lights.map(({ entity_id: id }) => {
            const light = this.describeLight(id);
            return h(
              "option",
              {
                value: `${group.entry_id}|${id}`,
                selected: id === this.targetId && group.entry_id === this.entryId,
                disabled: !light.kelvin,
              },
              light.kelvin ? light.name : `${light.name} (${light.available ? "can't change color" : "unavailable"})`,
            );
          }),
        ),
      ),
    );
    const referenceSelect = h(
      "select",
      {
        onchange: () => {
          this.referenceId = referenceSelect.value;
          this.showSetup();
          this.refocus("#reference");
        },
        id: "reference",
      },
      [["Same Lightener", references.siblings], ["Other lights", references.others]].map(
        ([label, ids]) =>
          ids.length
            ? h("optgroup", { label }, ids.map((id) =>
                h("option", { value: id, selected: id === this.referenceId }, this.describeLight(id).name)))
            : null,
      ),
    );

    const canMeasure = isCameraAvailable();
    this.show(
      notice,
      h(
        "div",
        {},
        h("h2", { tabindex: "-1" }, "Make one light look like another"),
        h(
          "p.lead",
          {},
          "Your phone's camera measures both lights and corrects the target until it matches. The reference stays as it is.",
        ),
      ),
      canMeasure ? null : this.createHttpsNotice(),
      this.referenceId ? null : this.createNotice("", "There is no light to compare with",
        "The reference has to be another light that can change its color or its white."),
      h(
        "div.pair",
        {},
        h("label", {}, h("span", {}, "Reference"), referenceSelect),
        h("label", {}, h("span", {}, "Target, to correct"), targetSelect),
      ),
      canMeasure && this.referenceId ? this.createPlan() : this.createSaved(),
    );
  }

  createHttpsNotice() {
    const { external_url: external, internal_url: internal } = this.hass.config || {};
    const secure = [external, internal].find((url) => url?.startsWith("https://"));
    const address = window.location.origin;
    return h(
      "div.notice",
      { role: "note" },
      icon("alert"),
      window.isSecureContext
        ? h("div", {}, h("b", {}, "This browser gives no access to a camera"),
            h("p", {}, "Open this page in the browser of your phone."))
        : h(
            "div",
            {},
            h("b", {}, "Measuring needs HTTPS"),
            h("p", {}, "Browsers only give the camera to pages with a secure address, and this one is ",
              h("code", {}, address), ". There is no way around it, and guessing the colors by eye is not worth saving."),
            secure
              ? h("p", {}, "Your Home Assistant also has a secure address: ",
                  h("a", { href: `${secure.replace(/\/$/, "")}/lightener` }, secure))
              : h("p", {}, "Open Home Assistant through Home Assistant Cloud, or through your own domain with a certificate. ",
                  h("a", { href: "https://www.home-assistant.io/docs/configuration/remote/", target: "_blank", rel: "noreferrer" }, "How to set it up")),
          ),
    );
  }

  get plan() {
    const reference = this.describeLight(this.referenceId);
    const target = this.describeLight(this.targetId);
    const group = this.groups.find(({ entry_id: id }) => id === this.entryId);
    const read = this.trip?.profile;
    const kelvins = reference.kelvin && target.kelvin
      ? read?.kelvins || plannedKelvins(reference)
      : [];
    const canColor = reference.color && target.color && (read?.color ?? true);
    return {
      reference,
      target,
      // They would add their light to the wall.
      others: group.lights
        .map((light) => light.entity_id)
        .filter((id) => id !== this.targetId && id !== this.referenceId && this.hass.states[id]),
      available: { kelvins, color: canColor },
      kelvins: this.measure.kelvin ? kelvins : [],
      color: this.measure.color && canColor,
    };
  }

  createPlan() {
    const { reference, target, available, kelvins, color, others } = this.plan;
    const unavailable = [reference, target].find((light) => !light.available);
    const steps = (options) => count(planSteps({ kelvins: [], color: false, ...options }).length, "step");
    const noColor = [reference, target].find((light) => !light.color);

    const choice = (key, title, isPossible, text) =>
      h(
        `label.choice${isPossible ? "" : ".off"}`,
        {},
        h("input", {
          type: "checkbox",
          checked: isPossible && this.measure[key],
          disabled: !isPossible,
          onchange: (event) => {
            this.measure[key] = event.target.checked;
            start.disabled = !this.measurable;
          },
        }),
        h("b", {}, title),
        h("small", {}, text),
      );
    const start = h(
      "button.primary",
      { type: "button", disabled: Boolean(unavailable) || !(kelvins.length || color), onclick: () => this.openBench() },
      this.trip ? `Go on to ${target.name}` : "Open the camera",
    );
    const place = (isApart, title, text) =>
      h(
        "label.choice",
        {},
        h("input", {
          type: "radio",
          name: "place",
          checked: this.isApart === isApart,
          onchange: () => {
            this.isApart = isApart;
            this.endTrip();
            this.showSetup();
            this.refocus("[name=place]:checked");
          },
        }),
        h("b", {}, title),
        h("small", {}, text),
      );

    return h(
      "div",
      { style: { display: "grid", gap: "28px" } },
      this.trip
        ? h("div.notice.good", { role: "status" }, icon("check"), h("div", {},
            h("b", {}, `${reference.name} is read, and the camera is still on`),
            h("p", {}, "Pick the next target and take the same sheet of paper to it."),
            h("div", {}, h("button.quiet", { type: "button", onclick: () => {
              this.endTrip();
              this.showSetup();
            } }, "Turn the camera off"))))
        : h(
            "fieldset",
            {},
            h("legend", {}, "Where the lights are"),
            place(true, "In different places",
              "Read the reference, then walk to the target. One reference works for as many targets as you want."),
            place(false, "Side by side",
              "Both in the same picture, on the same wall. Works with any phone."),
          ),
      h(
        "fieldset",
        {},
        h("legend", {}, "What to measure"),
        choice("kelvin", "Whites", available.kelvins.length > 0,
          available.kelvins.length
            ? `${available.kelvins[0]} to ${available.kelvins.at(-1)} K, ${steps({ kelvins: available.kelvins })}`
            : this.trip
              ? `Not read from ${reference.name} this time`
              : `${reference.name} can't show any of the whites that are measured`),
        choice("color", "Colors", available.color,
          available.color
            ? `Red, green and blue, ${steps({ color: true })}`
            : noColor
              ? `${noColor.name} has no colors`
              : `Not read from ${reference.name} this time`),
      ),
      h(
        "div",
        {},
        h("h3", {}, "Before you start"),
        h(
          "ul.tips",
          { style: { "margin-top": "8px" } },
          this.isApart
            ? h("li", {}, "Take a white sheet of paper with you and use the same one at every light: another paper, or a wall, has another white.")
            : h("li", {}, "Point both lamps at the same white wall or sheet of paper, side by side, without overlapping."),
          h("li", {}, this.isApart ? "Make each room as dark as you can." : "Make the room as dark as you can."),
          h("li", {}, "Lean the phone on something. It can't move while measuring."),
          this.isApart
            ? h("li", {}, "Keep this page open while you walk. If the screen turns off or you switch apps, the reference has to be read again.")
            : null,
          others.length
            ? h("li", {}, `The other lights of this Lightener (${others.map((id) => this.describeLight(id).name).join(", ")}) go off meanwhile. Everything goes back to how it was at the end.`)
            : h("li", {}, "Both lights go back to how they were at the end."),
        ),
      ),
      unavailable ? this.createNotice("bad", `${unavailable.name} is unavailable`, "Check that it has power.") : null,
      this.createSaved(),
      h("div.save", {}, h("div.actions", {}, start)),
    );
  }

  get measurable() {
    const { kelvins, color, reference, target } = this.plan;
    return Boolean(kelvins.length || color) && reference.available && target.available;
  }

  /** What is saved now, to copy it or remove it. */
  createSaved() {
    const { calibration, name } = this.describeLight(this.targetId);
    const description = describeSaved(calibration);
    if (!description) {
      return h("p.hint", {}, `${name} has no calibration saved.`);
    }

    const clear = (label, parts) => {
      const confirm = h("span.actions", { hidden: true, role: "group", "aria-label": `Clear ${label}` },
        h("button.secondary", {
          type: "button",
          onclick: () =>
            this.save(Object.fromEntries(parts.map((part) => [part, {}])), "Cleared", `${name} gets the ${label} exactly as they are asked for again.`),
        }, `Clear ${label} for good`),
        h("button.quiet", { type: "button", onclick: () => {
          confirm.hidden = true;
          button.hidden = false;
          button.focus();
        }, style: { margin: "0" } }, "Keep"),
      );
      const button = h("button.quiet", { type: "button", onclick: () => {
        button.hidden = true;
        confirm.hidden = false;
        confirm.firstChild.focus();
      } }, `Clear ${label}`);
      return [button, confirm];
    };

    return h(
      "div",
      {},
      h("h3", {}, "Saved now"),
      h("p.hint", {}, `${name} is corrected for ${description}.`),
      h("div.actions", { style: { margin: "4px 0" } },
        countPoints(calibration.color_temp) ? clear("whites", ["color_temp"]) : null,
        countPoints(calibration.rgb) ? clear("colors", ["rgb"]) : null,
      ),
      this.createJson(calibration),
    );
  }

  createJson(calibration) {
    const text = JSON.stringify(calibration, null, 2);
    const button = navigator.clipboard
      ? h("button.quiet", {
          type: "button",
          onclick: async () => {
            try {
              await navigator.clipboard.writeText(text);
              button.textContent = "Copied";
            } catch {
              button.textContent = "Could not copy, select it instead";
            }
          },
        }, "Copy")
      : null;
    return h("details", {}, h("summary", { style: { cursor: "pointer", "min-height": "32px" } }, "Show as JSON"),
      h("pre", { tabindex: "0" }, text), button);
  }

  createNotice(kind, title, text) {
    return h(`div.notice${kind ? `.${kind}` : ""}`, { role: kind === "bad" ? "alert" : "status" },
      icon(kind === "good" ? "check" : "alert"),
      h("div", {}, h("b", {}, title), text ? h("p", {}, text) : null));
  }

  /* Measuring */

  openBench(only = null) {
    if (!only) {
      const { kelvins, color } = this.plan;
      this.measured = { plan: { ...this.plan, kelvins, color }, results: { steps: new Map(), full: null } };
    }
    const { plan, results } = this.measured;
    if (this.isApart) this.trip ||= new Trip(plan);
    const marker = this.marker;
    this.bench = new Bench({
      hass: this.hass,
      plan,
      results,
      only,
      markers: this.isApart ? { reference: marker, target: marker } : this.markers,
      trip: this.trip,
      onClose: ({ error }) => {
        this.bench = null;
        const notice = error ? this.createNotice("bad", "The measurement stopped", error) : null;
        if (results.steps.size) this.showResults(notice);
        else this.showSetup(notice);
      },
    });
    this.main.replaceChildren(this.bench.element);
    this.bench.open();
  }

  /* Results */

  showResults(notice = null) {
    const { plan, results } = this.measured;
    const { reference, target } = plan;
    const steps = [...results.steps.values()];
    const order = planSteps(plan).map((step) => step.key);
    steps.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));

    const whites = steps.filter((step) => step.kind === "kelvin");
    const colors = steps.filter((step) => step.kind !== "kelvin");
    const calibration = buildCalibration(results);
    const usable = steps.filter((step) => step.kind !== "check" && isUsable(step)).length;
    const total = order.filter((key) => !key.startsWith("check")).length;
    const reversals = findReversals(calibration);

    this.show(
      notice,
      h(
        "div",
        {},
        h("h2", { tabindex: "-1" }, `${usable} of ${total} points matched`),
        h("p.lead", {}, `${target.name} compared with ${reference.name}. Open any row for its readings. Nothing is saved yet.`),
      ),
      reversals.map(({ name, input }) =>
        this.createNotice("", `${name} goes backwards at ${input}`,
          "It asks for less than the point below it, which is not how lights work. Measure that point again before saving."),
      ),
      whites.length ? this.createSection("Whites", "too red", "too blue", whites) : null,
      colors.length
        ? this.createSection("Colors", "too little", "too much", colors,
            results.full ? null : "Colors can't be saved: all of them build on the ones at full strength, and those didn't match.")
        : null,
      this.createSave(calibration, plan),
    );
  }

  createSection(title, low, high, steps, note = null) {
    const domain = findDomain(steps);
    return h(
      "div.section",
      {},
      h(
        "div.intro",
        {},
        h("h3", {}, title),
        h("div.legend", {},
          h("span", {}, h("i.before"), "before"),
          h("span", {}, h("i"), "after"),
          h("span", {}, h("i.ok"), "counts as matched")),
        note ? h("p", {}, note) : null,
      ),
      h(
        "div.steps",
        {},
        h("div.head", { "aria-hidden": "true" }, h("span", {}, "Asked"),
          h("span.ends", {}, h("span", {}, low), h("span", {}, high)), h("span", {}, "Mismatch")),
        steps.map((step) => stepRow(step, domain,
          () => this.openBench(step.kind === "check" ? "full-0" : step.key),
          () => !this.isApart || this.trip?.isReady)),
      ),
    );
  }

  createSave(calibration, plan) {
    const saved = plan.target.calibration;
    const parts = [
      ["color_temp", "Whites", countPoints(calibration.color_temp)],
      ["rgb", "Colors", Object.values(calibration.rgb || {}).reduce((n, c) => n + countPoints(c), 0)],
    ].filter(([key]) => calibration[key]);

    const again = h("button.secondary", { type: "button", onclick: () => this.showSetup() }, this.trip?.isReady ? "Don't save" : "Start over");
    if (!parts.length) {
      return h("div", {}, h("p", {}, "There is nothing to save."), h("div.actions", { style: { "margin-top": "12px" } }, again));
    }

    const chosen = new Set(parts.map(([key]) => key));
    const button = h(
      "button.primary",
      {
        type: "button",
        onclick: () =>
          this.save(
            Object.fromEntries([...chosen].map((key) => [key, calibration[key]])),
            "Saved",
            `${plan.target.name} now follows ${plan.reference.name}. Its Lightener already uses it.`,
            button,
          ),
      },
      `Save to ${plan.target.name}`,
    );

    return [
      this.createJson(calibration),
      h(
        "div.save",
        {},
        parts.length > 1
          ? h("div.actions", { role: "group", "aria-label": "What to save", style: { gap: "4px 20px" } },
              parts.map(([key, title, points]) =>
                h("label", { style: { display: "flex", gap: "8px", "align-items": "center", "min-height": "36px" } },
                  h("input", {
                    type: "checkbox", checked: true,
                    onchange: (event) => {
                      chosen[event.target.checked ? "add" : "delete"](key);
                      button.disabled = !chosen.size;
                    },
                  }),
                  `${title}, ${count(points, "point")}`)))
          : null,
        h("small", {},
          parts.some(([key]) => countPoints(saved[key]))
            ? "Replaces the points saved before for what you pick. The rest stays."
            : "Only what you pick is saved."),
        h("div.actions", {}, button, again),
      ),
    ];
  }

  async save(calibration, title, text, button = null) {
    if (button) button.disabled = true;
    const message = {
      type: "lightener/calibration/save",
      entry_id: this.entryId,
      entity_id: this.targetId,
      color_calibration: calibration,
    };
    try {
      const result = await this.hass.callWS(message);
      this.groups
        .find((group) => group.entry_id === this.entryId)
        .lights.find((light) => light.entity_id === this.targetId).color_calibration = result;
      this.showSetup(this.createNotice("good", title, text));
    } catch (error) {
      if (button) button.disabled = false;
      const notice = this.createNotice("bad", "It could not be saved", error.message || String(error));
      this.main.firstChild.prepend(notice);
      this.main.scrollTop = 0;
    }
  }
}

if (!customElements.get("lightener-calibration-panel")) {
  customElements.define("lightener-calibration-panel", LightenerCalibrationPanel);
}

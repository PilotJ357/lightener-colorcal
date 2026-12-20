/** Turns measurements into words, scales and tables. */

import { isUsable } from "./calibrate.js";
import { h, icon } from "./dom.js";
import { TOLERANCE, toPercent } from "./measure.js";

const CHANNELS = ["red", "green", "blue"];
const ROLE_NAMES = { reference: "reference", target: "target" };

const capitalize = (text) => text[0].toUpperCase() + text.slice(1);

export const formatPercent = (error) => {
  const percent = toPercent(error);
  return `${percent < 9.95 ? percent.toFixed(1) : Math.round(percent)}%`;
};

export function stepName(step) {
  switch (step.kind) {
    case "kelvin":
      return `${step.asked} K`;
    case "full":
      return `Full ${CHANNELS[step.channels[1]]}`;
    case "level":
      return `${capitalize(CHANNELS[step.channel])} ${step.asked}`;
    default:
      return capitalize(step.label);
  }
}

/** What was found to send to the light. */
export function stepValue(step) {
  if (step.kind === "check") return "check only";
  if (!isUsable(step)) return "not saved";
  if (step.kind === "kelvin") return `send ${step.value} K`;
  if (step.kind === "full") {
    return step.channels
      .map((channel, i) => [channel, step.value[i]])
      .sort((a, b) => a[0] - b[0])
      .map(([channel, value]) => `${capitalize(CHANNELS[channel])[0]} ${value}`)
      .join(", ");
  }
  return `send ${step.value}`;
}

/** The mismatch of a pair of channels, in words. */
export function describeError(error, [channel, anchor], isWhite) {
  if (Math.abs(error) <= TOLERANCE) return "Matched";
  const excess = error > 0 ? channel : anchor;
  const amount = formatPercent(error);
  return isWhite
    ? `Target is ${amount} too ${CHANNELS[excess]}`
    : `Target has ${amount} too much ${CHANNELS[excess]}`;
}

export function describeProblem(problem) {
  const where = problem.role
    ? `${capitalize(CHANNELS[problem.channel])} at the ${ROLE_NAMES[problem.role]} ring`
    : null;
  switch (problem.kind) {
    case "clipped":
      return {
        title: `${where} is overexposed`,
        help: "Move the ring to a dimmer part of its light, or go closer, so the lit wall or paper fills the picture.",
      };
    case "dark":
      return {
        title: `${where} is too dark to read`,
        help: "Move the ring to a brighter part of its light, or bring the lamp and the wall or paper closer.",
      };
    case "noisy":
      return {
        title: "The picture is too noisy to measure",
        help: "Make the ring larger, or bring the lamp and the wall or paper closer.",
      };
    default:
      return {
        title: "The colors never stopped changing",
        help: "Keep the phone still, and pause anything else that controls these lights, such as Adaptive Lighting or effects.",
      };
  }
}

export function describeAimError(error) {
  switch (error.kind) {
    case "swapped":
      return {
        title: "The rings were on each other's light",
        help: "They are swapped now. Start again.",
      };
    case "no-lock":
      return {
        title: "This browser can't lock the white balance of the camera",
        help: "Without that, readings of two lights in different places can't be compared. Chrome on Android and Safari on iPhone have the option, but it depends on the phone and its version. Lights that fit in one picture don't need it.",
      };
    case "not-locked":
      return {
        title: error.change === undefined
          ? `The light only showed ${Math.round((100 * error.seen) / error.expected)}% of its change of white`
          : `The same white looked ${formatPercent(error.change)} different a few seconds later`,
        help: `${error.change === undefined
          ? "The camera may be correcting the colors, or other lights reach the paper."
          : "The phone moved, or the camera corrects the colors even though its white balance is locked."} Fill the ring with white paper only, turn off every other lamp, and lean the phone on something. If there is a camera to choose, take one with a single lens. Lights that fit in one picture don't need any of this.`,
      };
    case "drifted":
      return {
        title: `The same white looked ${formatPercent(error.change)} different at the end`,
        help: "The phone moved, or the light of the room changed. Slow changes count, such as Adaptive Lighting in another lamp. The reference has to be read again.",
      };
    case "disturbed":
      return {
        title: `Something else turned on ${error.lights.join(", ")}`,
        help: "Its light spoils the readings. Pause what controls it, such as an automation or Adaptive Lighting, and start again.",
      };
    case "not-on-light":
      if (error.isAlone) {
        return {
          title: "The ring barely got darker when the light went off",
          help: "Put the ring on the light of that lamp, make the room darker, or check that the light responds.",
        };
      }
      return {
        title: `The ${ROLE_NAMES[error.role]} ring isn't on the ${ROLE_NAMES[error.role]} light`,
        help: "Switching that light off and on changed nothing inside of the ring. Move it, or check that the light responds.",
      };
    case "overlap":
      return {
        title: `${Math.round(error.share * 100)}% of the light in the ${ROLE_NAMES[error.role]} ring comes from somewhere else`,
        help: "The most that works is 30%. Move the lamps apart, or darken the room.",
      };
    default:
      return describeProblem(error.problem);
  }
}

/** Why a step has the result it has. */
export function explainStep(step) {
  const notes = [];
  switch (step.status) {
    case "matched":
      notes.push(`Within ${formatPercent(TOLERANCE)} of the reference.`);
      break;
    case "closest":
      notes.push("The light has no step that gets closer.");
      break;
    case "range":
      notes.push(
        `The match is beyond what the light can do: at ${step.limit ?? step.value}${
          step.kind === "kelvin" ? " K, its limit," : ""
        } it is still ${formatPercent(step.after)} off. Left out, instead of saving the limit as if it matched.`,
      );
      break;
    case "unresponsive":
      notes.push("The light was sent a clearly different value and its color didn't change.");
      break;
    case "unstable":
      notes.push("The readings didn't agree on a value.");
      break;
    case "blocked":
      notes.push("It is compared with red at a level that could not be measured.");
      break;
    case "agrees":
      notes.push("This color wasn't used to find the curves, and it matches with them.");
      break;
    case "disagrees":
      notes.push(
        "This color wasn't used to find the curves, and it doesn't match with them. The LEDs of both lights are probably different reds, greens or blues, which no curve can correct in every color.",
      );
      break;
    default: {
      const problem = step.readings.map((r) => r.problem).find(Boolean);
      const { title, help } = describeProblem(problem || { kind: step.status });
      notes.push(`${title}. ${help}`);
    }
  }
  if (Math.abs(step.tint ?? 0) > 0.05) {
    notes.push(
      `At this point the target is ${formatPercent(step.tint)} ${
        step.tint > 0 ? "greener" : "pinker"
      } than the reference. Kelvin only goes from red to blue, so it can't correct that.`,
    );
  }
  return notes;
}

const WORDS = {
  matched: "Matched",
  closest: "Closest",
  agrees: "Agrees",
  disagrees: "Disagrees",
  range: "Out of range",
  blocked: "Not measured",
  unresponsive: "No response",
  unstable: "Unstable",
  clipped: "Overexposed",
  dark: "Too dark",
  noisy: "Noisy",
  unsettled: "Unsteady",
};

export const statusWord = (step) => WORDS[step.status] || "Failed";
export const isGood = (step) => isUsable(step) || step.status === "agrees";

/** Where an error goes on a scale, in percent. The ends are for anything beyond it. */
const position = (error, domain) =>
  50 + 50 * Math.max(-1, Math.min(1, error / domain));

/** A scale with the match in the center, and the tolerance around it. */
export function scale(domain, marks = []) {
  const at = (error) => `${position(error, domain)}%`;
  return h(
    "div.scale",
    { "aria-hidden": "true" },
    h("span.band", {
      style: { left: at(-TOLERANCE), right: `${position(-TOLERANCE, domain)}%` },
    }),
    marks.length === 2
      ? h("span.link", {
          style: {
            left: `${Math.min(...marks.map((m) => position(m.error, domain)))}%`,
            right: `${100 - Math.max(...marks.map((m) => position(m.error, domain)))}%`,
          },
        })
      : null,
    marks.map(({ error, kind }) => h(`span.mark.${kind}`, { style: { left: at(error) } })),
  );
}

/** A scale that fits all the steps of a table, so their marks can be compared. */
export const findDomain = (steps) =>
  Math.max(
    0.15,
    ...steps.flatMap((s) => [s.before, s.after]).map((error) => Math.abs(error ?? 0)),
  ) * 1.05;

const formatLight = (rgb) => rgb.map((v) => (v * 100).toFixed(1)).join(" ");
const formatSent = (color) => (color.rgb ? color.rgb.join(" ") : `${color.kelvin} K`);

/** Everything that was read for a step. */
function readingsTable(step) {
  return h(
    "div.table-scroll",
    { tabindex: "0", role: "region", "aria-label": `Readings for ${stepName(step)}` },
    h(
      "table",
      {},
      h(
        "thead",
        {},
        h(
          "tr",
          {},
          ["Sent to target", "Reference R G B", "Target R G B", "In the target", "Noise"].map(
            (text) => h("th", { scope: "col" }, text),
          ),
        ),
      ),
      h(
        "tbody",
        {},
        step.readings.map((reading) =>
          h(
            "tr",
            {},
            h("td", {}, formatSent(reading.sent.target)),
            h("td", {}, formatLight(reading.reference)),
            h("td", {}, formatLight(reading.target)),
            h(
              "td",
              {},
              reading.error === null
                ? describeProblem(reading.problem).title
                : `${formatPercent(reading.error)} more ${
                    CHANNELS[reading.pair[reading.error > 0 ? 0 : 1]]
                  }`,
            ),
            h("td", {}, reading.noise === null ? "–" : `±${formatPercent(reading.noise)}`),
          ),
        ),
      ),
    ),
  );
}

/**
 * A row with the result of a step, which opens to show its readings.
 *
 * `canRepeat` is asked when it opens, as the camera may be gone by then.
 */
export function stepRow(step, domain, onRepeat, canRepeat = () => true) {
  const marks = [
    { error: step.before, kind: "before" },
    { error: step.after, kind: "after" },
  ].filter(({ error }) => error !== null && error !== undefined);
  const good = isGood(step);
  const last = step.readings.at(-1);
  const repeat = h(
    "button.quiet",
    { type: "button", onclick: () => canRepeat() && onRepeat(step) },
    ["full", "check"].includes(step.kind)
      ? "Measure all colors again"
      : `Measure ${stepName(step)} again`,
  );

  return h(
    "details.step",
    {
      "data-key": step.key,
      ontoggle: () => repeat.hidden = !canRepeat(),
    },
    h(
      "summary",
      {},
      h("span.what", {}, h("b", {}, stepName(step)), h("small", {}, stepValue(step))),
      scale(domain, marks),
      h(
        `span.result.${good ? "good" : "bad"}`,
        {},
        icon(good ? "check" : "alert"),
        h(
          "span",
          {},
          h("b", {}, statusWord(step)),
          h(
            "small",
            {},
            [step.before, step.after]
              .filter((error) => error !== null && error !== undefined)
              .map(formatPercent)
              .join(" → ") || "no reading",
          ),
        ),
      ),
      icon("chevron"),
    ),
    h(
      "div.evidence",
      {},
      explainStep(step).map((note) => h("p", {}, note)),
      last && readingsTable(step),
      last && h(
        "p.hint",
        {},
        `Linear light, in % of what the camera can take, averaged over ${last.frames} frames. The exposure changes between readings, so what counts is the proportion of the three values.`,
      ),
      repeat,
    ),
  );
}

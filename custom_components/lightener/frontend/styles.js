/** Only the theme of Home Assistant decides the colors. Matching lights add the rest. */
export const styles = `
:host {
  --ink: var(--primary-text-color, #141414);
  --muted: var(--secondary-text-color, #5e5e5e);
  --ground: var(--primary-background-color, #fafafa);
  --surface: var(--card-background-color, #fff);
  --line: var(--divider-color, #e0e0e0);
  --accent: var(--primary-color, #03a9f4);
  --on-accent: var(--text-primary-color, #fff);
  --good: var(--success-color, #43a047);
  --bad: var(--error-color, #db4437);
  --warn: var(--warning-color, #ffa600);
  --radius: var(--ha-card-border-radius, 12px);
  display: flex;
  flex-direction: column;
  height: 100vh;
  height: 100dvh;
  background: var(--ground);
  color: var(--ink);
  font: 400 1rem/1.45 var(--ha-font-family-body, var(--paper-font-body1_-_font-family, Roboto, system-ui, sans-serif));
  font-variant-numeric: tabular-nums;
  -webkit-text-size-adjust: 100%;
}
* { box-sizing: border-box; }
h1, h2, p, fieldset, ul { margin: 0; padding: 0; border: 0; }
[hidden] { display: none !important; }
.icon { width: 1.25em; height: 1.25em; fill: currentColor; flex: none; }
small, .hint { font-size: .8125rem; line-height: 1.4; color: var(--muted); }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
h1:focus, h2:focus { outline: none; }

/* Header, as the one of other panels */
header {
  display: flex; align-items: center; gap: 4px; flex: none;
  height: calc(var(--header-height, 56px) + env(safe-area-inset-top));
  padding: env(safe-area-inset-top) 16px 0;
  background: var(--app-header-background-color, var(--accent));
  color: var(--app-header-text-color, var(--on-accent));
  border-bottom: var(--app-header-border-bottom, none);
}
header h1 { font-size: 1.25rem; font-weight: 400; line-height: 1; }
header button {
  width: 48px; height: 48px; margin-left: -12px; padding: 12px; border: 0; border-radius: 50%;
  background: none; color: inherit; font-size: 1.2rem; cursor: pointer;
}

main { flex: 1; min-height: 0; overflow: auto; }
.page { max-width: 760px; margin: 0 auto; padding: 20px 16px calc(24px + env(safe-area-inset-bottom)); display: grid; gap: 28px; }
h2 { font-size: 1.5rem; font-weight: 500; line-height: 1.2; letter-spacing: -.01em; text-wrap: balance; }
h3 { margin: 0; font-size: 1rem; font-weight: 500; }
.lead { margin-top: 8px; color: var(--muted); max-width: 60ch; }

/* Buttons */
button, select, input { font: inherit; }
input { accent-color: var(--accent); }
.primary, .secondary, .quiet {
  min-height: 48px; padding: 0 20px; border-radius: 24px; border: 1px solid transparent;
  font-weight: 500; cursor: pointer; touch-action: manipulation; transition: transform .1s ease-out, opacity .1s;
}
.primary { background: var(--accent); color: var(--on-accent); }
.secondary { background: none; border-color: var(--line); color: var(--ink); }
.quiet { background: none; color: var(--ink); text-decoration: underline; text-decoration-color: var(--line); text-underline-offset: 4px; padding: 0 12px; margin-left: -12px; }
.primary:active, .secondary:active, .quiet:active { transform: scale(.97); }
button:disabled { opacity: .45; cursor: default; transform: none; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.actions .primary { flex: 1 1 200px; }

/* The two lights, side by side like the halves of the comparator */
.pair { display: grid; grid-template-columns: 1fr 1fr; background: var(--surface); border-radius: var(--radius); border: 1px solid var(--line); }
.pair label { display: grid; gap: 6px; padding: 14px 14px 10px; min-width: 0; }
.pair label + label { border-left: 1px solid var(--line); }
.pair span { font-size: .8125rem; color: var(--muted); }
.pair select {
  width: calc(100% + 4px); min-height: 44px; border: 0; padding: 0; margin-left: -4px; background: transparent; color: var(--ink);
  font-size: 1.0625rem; font-weight: 500; text-overflow: ellipsis; cursor: pointer;
}
.pair option, .pair optgroup { background: var(--surface); color: var(--ink); font-size: 1rem; }

.choice { display: grid; grid-template-columns: auto 1fr; gap: 2px 12px; align-items: center; padding: 12px 0; cursor: pointer; }
.choice + .choice { border-top: 1px solid var(--line); }
.choice input { width: 22px; height: 22px; margin: 0; }
.choice small { grid-column: 2; }
.choice.off { cursor: default; color: var(--muted); }
fieldset legend { padding: 0; margin-bottom: 4px; font-weight: 500; }
.tips { display: grid; gap: 8px; padding-left: 1.2em; max-width: 62ch; }

.notice { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; padding: 14px 16px; border-radius: var(--radius); background: var(--surface); border: 1px solid var(--line); }
.notice > .icon { color: var(--warn); margin-top: 1px; }
.notice.bad > .icon { color: var(--bad); }
.notice.good > .icon { color: var(--good); }
.notice > div { display: grid; gap: 6px; min-width: 0; }
.notice code { overflow-wrap: anywhere; }
a { color: var(--accent); }

/* Camera */
.bench { height: 100%; display: grid; grid-template-rows: minmax(0, 1fr) auto; }
.stage { position: relative; overflow: hidden; background: #000; touch-action: none; }
.stage video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.ring {
  position: absolute; left: 0; top: 0; padding: 0; border: 0; background: none; border-radius: 50%;
  cursor: grab; touch-action: none; color: #fff;
}
.ring::before { content: ""; position: absolute; inset: 0; border-radius: 50%; border: 2px solid #fff; box-shadow: 0 0 0 1.5px rgb(0 0 0 / .65), inset 0 0 0 1.5px rgb(0 0 0 / .65); }
.ring::after { content: ""; position: absolute; inset: min(0px, calc((100% - 56px) / 2)); }
.ring:active { cursor: grabbing; }
.ring:focus-visible { outline-offset: 6px; outline-color: #fff; }
.ring span {
  position: absolute; left: 50%; bottom: calc(100% + 8px); transform: translateX(-50%); white-space: nowrap;
  padding: 2px 10px; border-radius: 12px; background: rgb(0 0 0 / .72); font-size: .8125rem; font-weight: 500;
}
.measuring .ring { cursor: default; pointer-events: none; }

.sheet {
  position: relative; display: grid; gap: 14px; padding: 0 16px calc(16px + env(safe-area-inset-bottom));
  background: var(--surface); text-align: center; justify-items: center;
}
.sheet > * { max-width: 520px; }
.sheet .wide { width: 100%; }

/* The comparator: one circle, half reference, half target. One gradient, not two
   elements, so nothing but the colors can draw the line between them. */
.comparator {
  pointer-events: none; width: 168px; height: 168px; margin-top: -84px; border-radius: 50%; border: 6px solid var(--surface);
  background: linear-gradient(90deg, var(--reference, #555) 50%, var(--target, #555) 50%) padding-box, var(--surface) border-box;
  box-shadow: 0 0 0 2px var(--rim, transparent); transition: box-shadow .25s;
}
.comparator[hidden] + .halves { margin-top: 0; height: 8px; }
.halves { display: flex; justify-content: space-between; width: 292px; margin-top: -62px; height: 48px; font-size: .8125rem; color: var(--muted); pointer-events: none; }
.halves span { width: 56px; text-align: left; }
.halves span:last-child { text-align: right; }

.now h2 { font-size: 1.75rem; }
.now p { min-height: 1.5em; }
.now .verdict { font-size: 1.0625rem; }
.progress { width: 100%; height: 4px; border-radius: 2px; background: var(--line); overflow: hidden; }
.progress i { display: block; height: 100%; width: 100%; background: var(--ink); transform-origin: left; transform: scaleX(var(--done, 0)); transition: transform .3s ease-out; }
.sheet .setting { display: flex; gap: 12px; align-items: center; text-align: left; }
.sheet input[type=range] { flex: 1; min-width: 0; height: 32px; }
.sheet select { min-height: 44px; max-width: 100%; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--ink); padding: 0 8px; }
.sheet .notice { text-align: left; background: var(--ground); }

/* Scales */
.scale { position: relative; height: 24px; isolation: isolate; }
.scale::before { content: ""; position: absolute; left: 0; right: 0; top: 50%; height: 1px; background: var(--line); }
.scale::after { content: ""; position: absolute; left: 50%; top: 2px; bottom: 2px; width: 1px; background: var(--muted); }
.scale .band { position: absolute; top: 2px; bottom: 2px; min-width: 6px; background: var(--muted); opacity: .22; }
.scale .link { position: absolute; top: calc(50% - 1px); height: 2px; background: var(--muted); }
.scale .mark { position: absolute; top: 50%; width: 10px; height: 10px; margin: -5px; border-radius: 50%; background: var(--ink); box-shadow: 0 0 0 2px var(--surface); z-index: 1; }
.scale .mark.before { background: var(--surface); border: 2px solid var(--muted); }
.trace { width: 100%; }
.trace .scale { height: 14px; }
.trace .scale::after, .trace .scale .band { top: 0; bottom: 0; }
.trace .scale::before { display: none; }
.trace .rows { min-height: 70px; display: flex; flex-direction: column; }
.trace .rows::after { content: ""; flex: 1; width: 1px; margin: 0 auto; background: var(--line); }
.trace .scale:not(:last-child) .mark { background: var(--muted); width: 8px; height: 8px; margin: -4px; }
.ends { display: flex; justify-content: space-between; font-size: .8125rem; color: var(--muted); }

/* Results */
.section { display: grid; gap: 4px; }
.section .intro { display: grid; gap: 2px; margin-bottom: 8px; }
.steps { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
.steps .head, .step summary { display: grid; grid-template-columns: minmax(0, 1fr) auto 20px; gap: 6px 12px; align-items: center; padding: 10px 14px; }
.steps .head > span:not(.ends) { display: none; }
.steps .ends, .step summary .scale { grid-area: 2 / 1 / 3 / -1; }
.steps .head .ends { grid-row: 1; }
.steps .head { font-size: .8125rem; color: var(--muted); padding-block: 8px; }
.step { border-top: 1px solid var(--line); }
.step summary { list-style: none; cursor: pointer; min-height: 56px; }
.step summary::-webkit-details-marker { display: none; }
.step summary:focus-visible { outline-offset: -3px; }
.step b { font-weight: 500; display: block; line-height: 1.3; }
.step small { display: block; white-space: nowrap; }
.step .icon-chevron { color: var(--muted); transition: transform .15s; }
.step[open] .icon-chevron { transform: rotate(180deg); }
.result { display: flex; min-width: 124px; gap: 6px; align-items: start; line-height: 1.3; }
.result .icon { width: 18px; height: 18px; }
.result.good .icon { color: var(--good); }
.result.bad .icon { color: var(--bad); }
.evidence { display: grid; gap: 10px; padding: 4px 14px 14px; justify-items: start; }
.evidence p { max-width: 65ch; }
.table-scroll { overflow-x: auto; max-width: 100%; }
table { border-collapse: collapse; font-size: .8125rem; white-space: nowrap; }
th, td { text-align: right; padding: 5px 16px 5px 0; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-weight: 400; }
th:first-child, td:first-child { text-align: left; }
.legend { display: flex; gap: 16px; flex-wrap: wrap; font-size: .8125rem; color: var(--muted); }
.legend i { display: inline-block; width: 10px; height: 10px; border-radius: 50%; background: var(--ink); margin-right: 6px; }
.legend i.before { background: none; border: 2px solid var(--muted); }
.legend i.ok { border-radius: 0; background: var(--muted); opacity: .4; }
.save { position: sticky; bottom: 0; z-index: 2; margin: 0 -16px calc(-24px - env(safe-area-inset-bottom)); padding: 12px 16px calc(12px + env(safe-area-inset-bottom)); background: var(--surface); border-top: 1px solid var(--line); display: grid; gap: 4px; }
pre { margin: 0; padding: 12px 14px; max-height: 260px; overflow: auto; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); font: .8125rem/1.5 var(--ha-font-family-code, ui-monospace, monospace); }

@media (min-width: 760px), (orientation: landscape) and (max-height: 520px) {
  .bench { grid-template: minmax(0, 1fr) / minmax(0, 1fr) minmax(320px, 420px); }
  .sheet { align-content: center; overflow: auto; padding: 16px 24px; }
  .comparator { margin-top: 0; box-shadow: 0 0 0 2px var(--rim, var(--line)); }
  .steps .head, .step summary { grid-template-columns: 130px minmax(0, 1fr) 130px 20px; gap: 20px; }
  .steps .head > span:not(.ends) { display: inline; }
  .steps .ends, .steps .head .ends, .step summary .scale { grid-area: auto; }
  .save { border: 1px solid var(--line); border-bottom: 0; border-radius: var(--radius) var(--radius) 0 0; margin-inline: 0; }
}
@media (orientation: landscape) and (max-height: 520px) {
  .comparator { width: 96px; height: 96px; }
  .halves { width: 220px; margin-top: -50px; }
  .sheet { gap: 8px; align-content: start; }
  .trace .rows { min-height: 28px; }
}
@media (prefers-reduced-motion: reduce) {
  * { transition: none !important; }
  .primary:active, .secondary:active, .quiet:active { transform: none; }
}
@media (forced-colors: active) {
  .comparator { forced-color-adjust: none; }
  .scale .mark, .scale .band, .progress i { forced-color-adjust: none; }
}
`;

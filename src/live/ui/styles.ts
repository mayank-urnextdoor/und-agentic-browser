/** Live view stylesheet (served as /assets/app.css). System fonts only; no external resources. */
export const LIVE_CSS = `
:root {
  --bg: #eef0ee;
  --surface: #fafaf9;
  --surface-2: #f3f4f2;
  --text: #1c2024;
  --muted: #59626a;
  --border: #d5d9d5;
  --accent: #0b6b62;
  --accent-text: #f6fbfa;
  --accent-soft: #dcefeb;
  --danger: #a8281f;
  --danger-soft: #f7e3e0;
  --pending: #7a5200;
  --pending-soft: #f6ead2;
  --focus: #0b6b62;
  --shadow: 0 1px 2px rgb(28 40 38 / 0.06), 0 4px 16px rgb(28 40 38 / 0.06);
  --radius: 8px;
  --mono: ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, monospace;
  --sans: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  color-scheme: light;
}
:root[data-theme="dark"] {
  --bg: #111315;
  --surface: #181b1e;
  --surface-2: #1f2326;
  --text: #e4e7e9;
  --muted: #9ba4ab;
  --border: #2d3338;
  --accent: #5cc3b6;
  --accent-text: #0c1a18;
  --accent-soft: #173431;
  --danger: #f19087;
  --danger-soft: #3a1f1c;
  --pending: #e6b85c;
  --pending-soft: #33291a;
  --focus: #5cc3b6;
  --shadow: 0 1px 2px rgb(0 0 0 / 0.3), 0 4px 16px rgb(0 0 0 / 0.25);
  color-scheme: dark;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #111315;
    --surface: #181b1e;
    --surface-2: #1f2326;
    --text: #e4e7e9;
    --muted: #9ba4ab;
    --border: #2d3338;
    --accent: #5cc3b6;
    --accent-text: #0c1a18;
    --accent-soft: #173431;
    --danger: #f19087;
    --danger-soft: #3a1f1c;
    --pending: #e6b85c;
    --pending-soft: #33291a;
    --focus: #5cc3b6;
    --shadow: 0 1px 2px rgb(0 0 0 / 0.3), 0 4px 16px rgb(0 0 0 / 0.25);
    color-scheme: dark;
  }
}

* { box-sizing: border-box; }
html, body { margin: 0; }
body {
  min-height: 100dvh;
  background: var(--bg);
  color: var(--text);
  font: 15px/1.5 var(--sans);
  -webkit-font-smoothing: antialiased;
}
[hidden] { display: none !important; }
p { margin: 0; }
h2 { margin: 0; }
button, input { font: inherit; color: inherit; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }

.skip { position: absolute; left: -999px; top: 8px; background: var(--surface); padding: 8px 12px; border-radius: var(--radius); z-index: 10; }
.skip:focus { left: 8px; }

.bar {
  display: flex; align-items: center; gap: 16px;
  padding: 10px 20px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  position: sticky; top: 0; z-index: 5;
}
.brand { font-weight: 600; letter-spacing: -0.01em; }
.brand-name { color: var(--accent); }
.conn { color: var(--muted); font-size: 13px; margin-left: auto; }
.conn[data-state="live"] { color: var(--accent); }
.conn[data-state="down"] { color: var(--danger); }

button { cursor: pointer; border-radius: var(--radius); border: 1px solid transparent; padding: 7px 14px; font-weight: 550; white-space: nowrap; transition: transform 0.12s ease, background-color 0.12s ease; }
button:active { transform: translateY(1px); }
.primary { background: var(--accent); color: var(--accent-text); }
.primary:hover { filter: brightness(1.06); }
.secondary { background: var(--surface); border-color: var(--border); }
.secondary:hover { background: var(--surface-2); }
.ghost { background: transparent; border-color: var(--border); color: var(--muted); font-weight: 500; font-size: 13px; padding: 5px 10px; }
.danger { background: var(--surface); border-color: var(--danger); color: var(--danger); }
.danger:hover { background: var(--danger-soft); }

.context {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 32px; align-items: center;
  padding: 14px 20px;
  border-bottom: 1px solid var(--border);
}
.context-main { min-width: 0; }
.page-title { font-weight: 600; font-size: 17px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.page-url { font: 13px/1.5 var(--mono); color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.facts { display: flex; gap: 24px; margin: 0; font-size: 13px; }
.facts div { min-width: 0; }
.facts dt { color: var(--muted); font-size: 12px; }
.facts dd { margin: 0; font-weight: 550; }
.facts .wide dd { font-weight: 450; max-width: 46ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.layout {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(320px, 1fr);
  grid-template-areas: "main side1" "main side2";
  grid-template-rows: auto 1fr;
  gap: 16px 20px;
  padding: 16px 20px 32px;
  max-width: 1600px;
  margin: 0 auto;
  align-items: start;
}
.col-main { grid-area: main; display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.col-side { grid-area: side1; display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.col-side-2 { grid-area: side2; }
.col-side:empty { display: none; }
.viewer { min-width: 0; }
.panels { min-width: 0; display: flex; flex-direction: column; }

.section-title { font-size: 15px; font-weight: 650; }
.trust-note, .hint, .viewer-note, .panel-meta { color: var(--muted); font-size: 13px; }

.screen {
  position: relative;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: hidden;
  min-height: 240px;
  display: grid; place-items: center;
}
.screen img { display: block; width: 100%; height: auto; }
.screen[data-control="on"] { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); cursor: crosshair; }
.empty { padding: 48px 24px; text-align: center; max-width: 44ch; }
.empty-title { font-weight: 600; }
.empty-body { color: var(--muted); font-size: 14px; margin-top: 4px; }
.viewer-note { margin-top: 8px; }

.approvals, .handoff {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 16px;
  box-shadow: var(--shadow);
}
.approvals { border-color: var(--pending); align-self: start; }
.approvals .trust-note { margin: 2px 0 12px; }
.handoff { border-color: var(--accent); display: grid; gap: 12px; }
.handoff-head { display: flex; gap: 16px; align-items: flex-start; justify-content: space-between; }
.handoff-reason { margin-top: 2px; }

.confirm { border-top: 1px solid var(--border); padding-top: 12px; margin-top: 12px; display: grid; gap: 10px; }
.confirm:first-child { border-top: 0; padding-top: 0; margin-top: 0; }
.confirm-head { display: flex; justify-content: space-between; gap: 12px; align-items: baseline; }
.confirm-headline { font-weight: 650; }
.countdown { font: 12px/1.4 var(--mono); color: var(--pending); white-space: nowrap; }
.confirm-reason { background: var(--pending-soft); color: var(--text); border-radius: 6px; padding: 8px 10px; font-size: 14px; }
.fields { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 12px; margin: 0; font-size: 13px; }
.fields dt { color: var(--muted); }
.fields dd { margin: 0; overflow-wrap: anywhere; }
.from-page { font-family: var(--mono); font-size: 12.5px; }
.from-page-tag { display: inline-block; margin-left: 6px; font: 11px/1.4 var(--sans); color: var(--muted); border: 1px solid var(--border); border-radius: 4px; padding: 0 4px; }
.confirm-actions { display: flex; gap: 8px; justify-content: flex-end; }

.type-row label { display: block; font-size: 13px; font-weight: 550; margin-bottom: 4px; }
.type-controls { display: flex; gap: 8px; }
.type-controls input {
  flex: 1; min-width: 0;
  background: var(--surface-2); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 7px 10px; font-family: var(--mono);
}
.keys { display: flex; flex-wrap: wrap; gap: 6px; }
.keys button { padding: 5px 10px; font-size: 13px; }

.tabs { display: flex; gap: 2px; border-bottom: 1px solid var(--border); }
.tabs [role="tab"] { background: transparent; border: 0; border-bottom: 2px solid transparent; border-radius: 0; padding: 8px 12px; color: var(--muted); font-weight: 550; }
.tabs [role="tab"][aria-selected="true"] { color: var(--text); border-bottom-color: var(--accent); }
.panel { padding-top: 10px; min-height: 0; }

.timeline, .audit { list-style: none; margin: 0; padding: 0; max-height: 64vh; overflow: auto; }
.timeline li { display: grid; grid-template-columns: 64px minmax(0, 1fr) auto; gap: 2px 12px; padding: 8px 2px; border-bottom: 1px solid var(--border); }
.timeline li:last-child { border-bottom: 0; }
.t-time { font: 12px/1.6 var(--mono); color: var(--muted); }
.t-main { min-width: 0; }
.t-title { font-weight: 600; }
.t-actor { color: var(--muted); font-weight: 450; font-size: 13px; margin-right: 6px; }
.t-target { font: 12.5px/1.5 var(--mono); overflow-wrap: anywhere; }
.t-detail { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
.tag { font-size: 12px; font-weight: 600; padding: 1px 8px; border-radius: 999px; align-self: start; white-space: nowrap; background: var(--surface-2); color: var(--muted); }
.tag[data-v="confirmed"], .tag[data-v="ok"] { background: var(--accent-soft); color: var(--accent); }
.tag[data-v="denied"], .tag[data-v="rejected"], .tag[data-v="error"] { background: var(--danger-soft); color: var(--danger); }
.tag[data-v="pending"] { background: var(--pending-soft); color: var(--pending); }

.audit li { font: 12px/1.55 var(--mono); padding: 6px 2px; border-bottom: 1px solid var(--border); overflow-wrap: anywhere; }
.audit .a-outcome[data-v="denied"], .audit .a-outcome[data-v="rejected"], .audit .a-outcome[data-v="error"] { color: var(--danger); }
.audit .a-outcome[data-v="confirmed"], .audit .a-outcome[data-v="ok"] { color: var(--accent); }

.snapshot {
  margin: 8px 0 0; padding: 12px;
  background: var(--surface-2); border: 1px solid var(--border); border-radius: var(--radius);
  font: 12px/1.55 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere;
  max-height: 64vh; overflow: auto;
}
.empty-inline { color: var(--muted); font-size: 14px; padding: 12px 2px; }

@media (max-width: 960px) {
  .layout { display: flex; flex-direction: column; padding: 12px 12px 24px; gap: 12px; }
  .col-main, .col-side { display: contents; }
  .approvals { order: 1; }
  .handoff { order: 2; }
  .viewer { order: 3; }
  .panels { order: 4; }
  .context { grid-template-columns: minmax(0, 1fr); padding: 12px; }
  .facts { flex-wrap: wrap; gap: 4px 20px; }
  .facts .wide dd { max-width: 100%; white-space: normal; }
  .bar { padding: 10px 12px; gap: 10px; }
  .handoff-head { flex-direction: column; }
  .handoff-head .primary { width: 100%; }
  .confirm-actions button { flex: 1; padding: 10px 14px; }
  .timeline, .audit, .snapshot { max-height: none; }
}

@media (prefers-reduced-motion: reduce) {
  * { transition: none !important; }
}
`;

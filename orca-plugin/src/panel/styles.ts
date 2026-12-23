// The panel's stylesheet. Colours come from Orca's `--orca-*` theme variables (Orca sets them in
// the frame and a `light` or `dark` class on <html>); the few status colours have a light and a
// dark variant. The fallbacks only matter outside Orca.
export const STYLES = `
:root {
  --bg: var(--orca-background, #fff);
  --fg: var(--orca-foreground, #18181b);
  --card: var(--orca-card, #fff);
  --card-fg: var(--orca-card-foreground, var(--fg));
  --muted: var(--orca-muted, #f4f4f5);
  --muted-fg: var(--orca-muted-foreground, #71717a);
  --primary: var(--orca-primary, #18181b);
  --primary-fg: var(--orca-primary-foreground, #fafafa);
  --secondary: var(--orca-secondary, #f4f4f5);
  --secondary-fg: var(--orca-secondary-foreground, #18181b);
  --accent: var(--orca-accent, #f4f4f5);
  --accent-fg: var(--orca-accent-foreground, #18181b);
  --danger: var(--orca-destructive, #dc2626);
  --border: var(--orca-border, #e4e4e7);
  --input: var(--orca-input, #e4e4e7);
  --ring: var(--orca-ring, #a1a1aa);
  --radius: var(--orca-radius, 8px);
  --ok: #16a34a;
  --warn: #d97706;
  --bad: var(--danger);
  --off: #a1a1aa;
  --tint: 12%;
  color-scheme: light;
}
html.dark {
  --ok: #4ade80;
  --warn: #fbbf24;
  --off: #71717a;
  --tint: 18%;
  color-scheme: dark;
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--fg); }
body {
  font: 13px/1.45 var(--orca-font-sans, system-ui, -apple-system, 'Segoe UI', sans-serif);
  -webkit-font-smoothing: antialiased;
}
.mono, code { font-family: var(--orca-font-mono, ui-monospace, 'Cascadia Code', Menlo, monospace); }
code { font-size: 12px; background: var(--muted); padding: 1px 5px; border-radius: 4px; }
h2, h3, h4, p { margin: 0; }
.app { position: fixed; inset: 0; display: flex; flex-direction: column; }
.panel-scroll { flex: 1; min-height: 0; overflow: auto; scrollbar-gutter: stable; }
/* Thin scrollbars in the theme's own colours (Orca draws its lists the same way), on a gutter kept
   free so nothing moves sideways when one appears. */
* { scrollbar-width: thin; scrollbar-color: color-mix(in srgb, var(--muted-fg) 40%, transparent) transparent; }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--muted-fg) 35%, transparent); border-radius: 999px;
  border: 2px solid transparent; background-clip: content-box;
}
::-webkit-scrollbar-thumb:hover { background-color: color-mix(in srgb, var(--muted-fg) 60%, transparent); }
::-webkit-scrollbar-corner { background: transparent; }
.icon { flex: none; display: block; }
.mark { flex: none; display: block; }
.muted { color: var(--muted-fg); }
.small { font-size: 12px; }
.grow { flex: 1 1 auto; min-width: 0; }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.row.center { justify-content: center; }
.row.between { justify-content: space-between; }
.stack { display: flex; flex-direction: column; gap: 10px; }
.stack-lg { display: flex; flex-direction: column; gap: 14px; }
.ok-text { color: var(--ok); display: inline-flex; gap: 6px; align-items: center; font-weight: 500; }
.bad-text { color: var(--bad); display: inline-flex; gap: 6px; align-items: center; font-weight: 500; }

/* Header */
.top { display: flex; align-items: center; gap: 10px; padding: 12px 12px 10px; }
.avatar {
  width: 30px; height: 30px; border-radius: 50%; flex: none; display: grid; place-items: center;
  background: var(--primary); color: var(--primary-fg); font-weight: 600; font-size: 14px;
}
.avatar-lg { width: 44px; height: 44px; font-size: 19px; }
.avatar.has-picture { background: transparent; overflow: hidden; font-size: 20px; }
.avatar img { width: 100%; height: 100%; display: block; border-radius: 50%; }
.top-text { flex: 1; min-width: 0; }
.top-name { font-weight: 600; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.top-sub { margin-top: 2px; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }

/* Tabs */
.tabs {
  display: flex; gap: 2px; margin: 0 8px; padding: 3px;
  background: var(--muted); border-radius: calc(var(--radius) + 2px);
  position: sticky; top: 0; z-index: 2;
}
.tab {
  all: unset; box-sizing: border-box; cursor: pointer; display: flex; flex-direction: column; align-items: center; gap: 3px;
  flex: 1 1 auto; padding: 6px 3px 5px; border-radius: var(--radius); color: var(--muted-fg); font-size: 11px; font-weight: 500; min-width: 0; letter-spacing: -.01em;
  transition: background .12s, color .12s;
}
.tab:hover { color: var(--fg); background: color-mix(in srgb, var(--card) 55%, transparent); }
.tab.is-on { background: var(--card); color: var(--fg); box-shadow: 0 1px 2px rgb(0 0 0 / .12); }
.tab:focus-visible { outline: 2px solid var(--ring); outline-offset: 1px; }
.tab-icon { position: relative; display: block; }
.tab-icon .dot { position: absolute; right: -4px; top: -3px; width: 8px; height: 8px; box-shadow: 0 0 0 2px var(--muted); }
.tab.is-on .tab-icon .dot { box-shadow: 0 0 0 2px var(--card); }
.tab .mark { filter: saturate(.55) opacity(.8); transition: filter .12s; }
.tab.is-on .mark, .tab:hover .mark { filter: none; }
.tab-label { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@media (max-width: 300px) { .tab-label { display: none; } .tab { padding: 7px 2px; } }

.body { padding: 14px 12px 72px; flex: 1; }

/* Cards */
.card { background: var(--card); color: var(--card-fg); border: 1px solid var(--border); border-radius: calc(var(--radius) + 2px); padding: 12px; }
.card-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }
.card-head h3 { display: flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 600; }
.card-head h3 .icon { color: var(--muted-fg); }
.section-title { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted-fg); font-weight: 600; margin-bottom: -6px; }

/* Buttons */
.btn {
  all: unset; box-sizing: border-box; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  height: 32px; padding: 0 12px; border-radius: var(--radius); font-weight: 500; font-size: 13px; white-space: nowrap;
  border: 1px solid transparent; transition: background .12s, opacity .12s, border-color .12s;
}
.btn-sm { height: 28px; padding: 0 10px; font-size: 12px; }
.btn-primary { background: var(--primary); color: var(--primary-fg); }
.btn-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--primary) 88%, var(--bg)); }
.btn-secondary { background: var(--secondary); color: var(--secondary-fg); border-color: var(--border); }
.btn-secondary:hover:not(:disabled) { background: var(--accent); }
.btn-ghost { color: var(--fg); }
.btn-ghost:hover:not(:disabled) { background: var(--accent); }
.btn-danger { color: var(--bad); border-color: color-mix(in srgb, var(--bad) 45%, transparent); }
.btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--bad) var(--tint), transparent); }
.btn:disabled { opacity: .5; cursor: default; }
.btn.is-busy { opacity: .85; }
.btn:focus-visible, .icon-btn:focus-visible, .choice:focus-visible, .tile:focus-visible, .list-row:focus-visible, .link-like:focus-visible, .segmented button:focus-visible {
  outline: 2px solid var(--ring); outline-offset: 2px;
}
.icon-btn {
  all: unset; box-sizing: border-box; cursor: pointer; width: 28px; height: 28px; display: grid; place-items: center;
  border-radius: var(--radius); color: var(--muted-fg);
}
.icon-btn:hover:not(:disabled) { background: var(--accent); color: var(--fg); }
.icon-btn:disabled { opacity: .5; cursor: default; }
.link-like { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 2px; color: var(--fg); font-weight: 500; font-size: 12px; }
.link-like:hover { text-decoration: underline; }
.link { color: inherit; font-weight: 500; text-decoration: underline; text-underline-offset: 2px; display: inline-flex; align-items: center; gap: 3px; }

/* Status */
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--off); }
.dot-ok { background: var(--ok); }
.dot-warn { background: var(--warn); }
.dot-bad { background: var(--bad); }
.pill { white-space: nowrap;
  display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px 2px 7px; border-radius: 999px; font-size: 11.5px; font-weight: 500;
  background: color-mix(in srgb, var(--off) var(--tint), transparent);
}
.pill-ok { background: color-mix(in srgb, var(--ok) var(--tint), transparent); }
.pill-warn { background: color-mix(in srgb, var(--warn) var(--tint), transparent); }
.pill-bad { background: color-mix(in srgb, var(--bad) var(--tint), transparent); }
.spinner {
  width: 14px; height: 14px; border-radius: 50%; flex: none; display: inline-block;
  border: 2px solid color-mix(in srgb, currentColor 25%, transparent); border-top-color: currentColor;
  animation: spin .7s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 2s; } * { transition: none !important; } }

/* Hero and empty states */
.hero { display: flex; gap: 12px; align-items: center; padding: 14px; border-radius: calc(var(--radius) + 2px); border: 1px solid var(--border); }
.hero h2 { font-size: 14px; font-weight: 600; }
.hero p { color: var(--muted-fg); font-size: 12px; margin-top: 2px; }
.hero-icon { width: 38px; height: 38px; border-radius: 50%; display: grid; place-items: center; flex: none; }
.hero-ok { background: color-mix(in srgb, var(--ok) 7%, var(--card)); }
.hero-ok .hero-icon { color: var(--ok); background: color-mix(in srgb, var(--ok) var(--tint), transparent); }
.hero-warn { background: color-mix(in srgb, var(--warn) 7%, var(--card)); }
.hero-warn .hero-icon { color: var(--warn); background: color-mix(in srgb, var(--warn) var(--tint), transparent); }
.hero-bad { background: color-mix(in srgb, var(--bad) 7%, var(--card)); }
.hero-bad .hero-icon { color: var(--bad); background: color-mix(in srgb, var(--bad) var(--tint), transparent); }
.empty { text-align: center; padding: 18px 8px 6px; display: flex; flex-direction: column; align-items: center; gap: 8px; }
.empty h2 { font-size: 15px; font-weight: 600; }
.empty p { max-width: 300px; }
.empty-art { color: var(--muted-fg); margin-bottom: 4px; }
.empty-art > .icon { width: 30px; height: 30px; }
.hero-marks { display: flex; align-items: center; gap: 8px; }

/* Steps and checklist */
.steps { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.steps li { display: flex; align-items: center; gap: 9px; color: var(--muted-fg); }
.steps li.is-now { color: var(--fg); font-weight: 600; }
.steps li.is-done { color: var(--fg); }
.step-num { width: 20px; height: 20px; border-radius: 50%; display: grid; place-items: center; font-size: 11px; font-weight: 600; border: 1px solid var(--border); flex: none; }
.is-now .step-num { background: var(--primary); color: var(--primary-fg); border-color: var(--primary); }
.is-done .step-num { background: color-mix(in srgb, var(--ok) var(--tint), transparent); color: var(--ok); border-color: transparent; }
.checklist { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.checklist li { display: flex; align-items: center; gap: 9px; padding: 7px 0; border-top: 1px solid var(--border); }
.checklist li:first-child { border-top: 0; padding-top: 0; }
.checklist li.is-done { color: var(--muted-fg); }
.checklist li.is-done .grow { text-decoration: line-through; text-decoration-color: color-mix(in srgb, var(--muted-fg) 50%, transparent); }
.check-box { width: 18px; height: 18px; border-radius: 5px; border: 1.5px solid var(--input); display: grid; place-items: center; flex: none; }
.is-done .check-box { background: var(--ok); border-color: var(--ok); color: #fff; }

/* Channel tiles */
.tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 8px; }
.tile {
  all: unset; box-sizing: border-box; cursor: pointer; display: flex; flex-direction: column; gap: 4px; padding: 12px;
  border-radius: calc(var(--radius) + 2px); border: 1px solid var(--border); background: var(--card); transition: border-color .12s, transform .12s;
}
.tile:hover { border-color: var(--ring); }
.tile.is-empty { border-style: dashed; background: transparent; }
.tile.is-empty .mark { filter: grayscale(1) opacity(.5); }
.tile-name { font-weight: 600; margin-top: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tile-state, .tile-sub { display: flex; align-items: center; gap: 6px; font-size: 12px; }

/* Facts */
.facts { display: grid; grid-template-columns: auto 1fr; gap: 6px 12px; margin: 0; font-size: 12.5px; }
.facts dt { color: var(--muted-fg); }
.facts dd { margin: 0; display: flex; align-items: center; gap: 6px; min-width: 0; overflow-wrap: anywhere; }
.big-status { display: flex; align-items: center; gap: 8px; font-size: 14px; }
.big-status .dot { width: 10px; height: 10px; }
.status-rows { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: var(--radius); }
.status-row { display: flex; justify-content: space-between; gap: 8px; padding: 8px 10px; font-size: 12.5px; }
.status-row + .status-row { border-top: 1px solid var(--border); }
.status-row > span:last-child { display: inline-flex; align-items: center; gap: 6px; font-weight: 500; }

/* Connector header */
.conn-head { display: flex; align-items: center; gap: 10px; }
.conn-title { font-size: 15px; font-weight: 600; }
.conn-side { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }

/* Fields */
.field { display: flex; flex-direction: column; gap: 5px; }
.field-label { font-size: 12px; font-weight: 500; }
.field-hint { font-size: 11.5px; color: var(--muted-fg); display: flex; align-items: center; gap: 6px; }
.field-hint .spinner { width: 11px; height: 11px; }
.field-error { font-size: 11.5px; color: var(--bad); display: flex; gap: 5px; align-items: flex-start; }
.field-error .icon { margin-top: 1px; }
.field-ok { font-size: 11.5px; color: var(--ok); display: flex; gap: 5px; align-items: center; }
.input {
  width: 100%; min-width: 0; height: 32px; padding: 0 10px; border-radius: var(--radius); border: 1px solid var(--input);
  background: transparent; color: var(--fg); font: inherit; outline: none; transition: border-color .12s, box-shadow .12s;
}
textarea.input { height: auto; padding: 7px 10px; resize: vertical; }
.input::placeholder { color: color-mix(in srgb, var(--muted-fg) 75%, transparent); }
.input:focus { border-color: var(--ring); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ring) 25%, transparent); }
.has-error .input { border-color: var(--bad); }
.input:disabled { opacity: .55; }
.input-row { display: flex; gap: 6px; }
.saved-mark { margin-left: auto; display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; font-weight: 500; color: var(--muted-fg); min-height: 14px; }
.saved-mark.is-saved { color: var(--ok); animation: saved-in .15s ease-out; }
.saved-mark .spinner { width: 11px; height: 11px; }
@keyframes saved-in { from { opacity: 0; } to { opacity: 1; } }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.saved-value { display: flex; align-items: center; gap: 8px; min-height: 32px; padding: 0 4px 0 10px; border: 1px solid var(--input); border-radius: var(--radius); }
.saved-value .ok-text { color: var(--ok); }
.saved-text { font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted-fg); }
.select { position: relative; }
.select-button { display: flex; align-items: center; gap: 8px; text-align: left; cursor: pointer; background: var(--bg); }
.select-button:disabled { cursor: default; }
.select-value { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.select-detail { flex: none; font-size: 11.5px; color: var(--muted-fg); }
.select-chevron { color: var(--muted-fg); transform: rotate(90deg); transition: transform .12s; }
.select.open .select-chevron { transform: rotate(-90deg); }
.select-list {
  position: absolute; left: 0; right: 0; top: calc(100% + 4px); z-index: 40; margin: 0; padding: 4px; list-style: none;
  max-height: 260px; overflow: auto; background: var(--card); color: var(--card-fg); border: 1px solid var(--border);
  border-radius: var(--radius); box-shadow: 0 10px 28px rgb(0 0 0 / .22);
}
.select-option { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-radius: calc(var(--radius) - 2px); cursor: pointer; }
.select-option.active { background: var(--accent); color: var(--accent-fg); }
.select-option.active .select-detail { color: inherit; opacity: .8; }
.select-option[aria-selected="true"] { font-weight: 600; }
.select-option[aria-disabled="true"] { color: var(--muted-fg); opacity: .55; cursor: default; }
.select-check { width: 14px; flex: none; display: inline-flex; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.paste { display: flex; align-items: center; gap: 8px; padding: 0 0 0 10px; border: 1.5px dashed var(--input); border-radius: var(--radius); color: var(--muted-fg); }
.paste:focus-within { border-color: var(--ring); border-style: solid; }
.paste .input { border: 0; box-shadow: none; padding-left: 0; }
.paste .spinner { margin-right: 10px; }

/* Webhook steps */
.field-label .step-num { width: 18px; height: 18px; font-size: 10.5px; margin-right: 7px; }
.step-num.is-done { background: color-mix(in srgb, var(--ok) var(--tint), transparent); color: var(--ok); border-color: transparent; }
.hook { display: flex; align-items: center; gap: 10px; padding: 8px 6px 8px 10px; border: 1px solid var(--border); border-radius: var(--radius); }
.hook .grow { display: flex; flex-direction: column; }
.spinner-sm { width: 11px; height: 11px; }

/* A code shown once to copy (invites) */
.secret-out { display: flex; align-items: center; gap: 8px; padding: 8px 8px 8px 10px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--muted); }
.secret-out code { flex: 1; min-width: 0; overflow-wrap: anywhere; background: none; padding: 0; font-size: 11.5px; }

/* Numbered how-to */
.howto { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; }

/* Secret field */
.secret { display: flex; align-items: center; gap: 4px; padding: 0 4px 0 10px; border: 1px solid var(--input); border-radius: var(--radius); color: var(--muted-fg); }
.secret:focus-within { border-color: var(--ring); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ring) 25%, transparent); }
.has-error .secret { border-color: var(--bad); }
.secret .input { border: 0; box-shadow: none; padding-left: 4px; }
.secret .ok-icon { color: var(--ok); }
.saved { margin-left: 8px; display: inline-flex; align-items: center; gap: 3px; color: var(--ok); font-weight: 500; font-size: 11px; }
.field-label { display: flex; align-items: center; }
.badge { margin-left: 6px; padding: 1px 6px; border-radius: 999px; font-size: 10.5px; font-weight: 600; background: color-mix(in srgb, var(--ok) var(--tint), transparent); color: var(--ok); vertical-align: 1px; }
.badge-neutral { background: var(--muted); color: var(--muted-fg); }
.badge-warn { background: color-mix(in srgb, var(--warn) var(--tint), transparent); color: var(--warn); }
.conn-title .badge { font-size: 10.5px; }
.count { min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px; background: var(--muted); color: var(--muted-fg); font-size: 11px; font-weight: 600; display: inline-grid; place-items: center; }
.paste.has-error { border-color: var(--bad); }

/* Switch, segmented control, choices */
.switch { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; user-select: none; font-size: 12.5px; }
.switch input { position: absolute; opacity: 0; width: 1px; height: 1px; }
.track { width: 30px; height: 18px; border-radius: 999px; background: var(--input); position: relative; transition: background .15s; flex: none; }
.thumb { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgb(0 0 0 / .3); transition: transform .15s; }
.switch input:checked + .track { background: var(--ok); }
.switch input:checked + .track .thumb { transform: translateX(12px); }
.switch input:focus-visible + .track { outline: 2px solid var(--ring); outline-offset: 2px; }
.switch.is-disabled { opacity: .55; cursor: default; }
.segmented { display: flex; padding: 3px; gap: 2px; background: var(--muted); border-radius: var(--radius); }
.segmented button {
  all: unset; box-sizing: border-box; cursor: pointer; flex: 1; text-align: center; padding: 5px 6px; border-radius: calc(var(--radius) - 2px);
  font-size: 12px; color: var(--muted-fg); white-space: nowrap;
}
.segmented button.is-on { background: var(--card); color: var(--fg); font-weight: 600; box-shadow: 0 1px 2px rgb(0 0 0 / .12); }
.segmented button:disabled { cursor: default; opacity: .6; }
.choices { display: flex; flex-direction: column; gap: 6px; }
.choice {
  all: unset; box-sizing: border-box; cursor: pointer; display: flex; align-items: center; gap: 10px; padding: 10px 12px;
  border: 1px solid var(--border); border-radius: var(--radius); transition: border-color .12s, background .12s;
}
.choice:hover:not(:disabled) { border-color: var(--ring); }
.choice.is-on { border-color: var(--primary); background: color-mix(in srgb, var(--primary) 5%, transparent); }
.choice:disabled { cursor: default; }
.choice-icon { width: 32px; height: 32px; border-radius: var(--radius); background: var(--muted); display: grid; place-items: center; flex: none; }
.choice-text { display: flex; flex-direction: column; gap: 1px; flex: 1; font-size: 12px; }
.choice-text strong { font-size: 13px; }
.radio { width: 16px; height: 16px; border-radius: 50%; border: 1.5px solid var(--input); flex: none; }
.choice.is-on .radio { border: 5px solid var(--primary); }

/* Lists and chips */
.list { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; }
.list-row {
  all: unset; box-sizing: border-box; cursor: pointer; display: flex; align-items: center; gap: 10px; padding: 9px 10px;
  border-top: 1px solid var(--border);
}
.list-row:first-child { border-top: 0; }
.list-row:hover:not(:disabled) { background: var(--accent); }
.list-row .grow { display: flex; flex-direction: column; }
.check-row input { margin: 0; width: 15px; height: 15px; accent-color: var(--primary); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip {
  display: inline-flex; align-items: center; gap: 5px; padding: 3px 4px 3px 8px; border-radius: 999px; font-size: 12px;
  background: var(--secondary); color: var(--secondary-fg); border: 1px solid var(--border);
}
.chip-x { all: unset; cursor: pointer; width: 18px; height: 18px; border-radius: 50%; display: grid; place-items: center; color: var(--muted-fg); }
.chip-x:hover { background: color-mix(in srgb, var(--bad) var(--tint), transparent); color: var(--bad); }

/* A list with selects in it must not cut off their menus. */
.list:has(.select) { overflow: visible; }

/* Connections, and who answers */
.back { color: var(--muted-fg); align-self: flex-start; gap: 4px; }
.back:hover { color: var(--fg); }
.back .icon { transform: rotate(180deg); }
.conn-row .grow > strong { overflow-wrap: anywhere; }
.warn-text { color: var(--warn); }
.route { cursor: default; flex-wrap: wrap; }
.route:hover:not(:disabled) { background: none; }
.route .grow { flex-basis: 140px; }
.route-picks { display: flex; gap: 6px; flex: 1 1 100%; }
.route-picks .select { flex: 1 1 0; min-width: 0; }
.check-row:has(.closed) { flex-wrap: wrap; }
.closed { flex: 1 1 100%; }
.note-action { margin-top: 6px; }
.answer { flex: none; }
.request:has(.select) { flex-wrap: wrap; }
.request:has(.select) .grow { flex-basis: 200px; }
.answer:has(.select) { flex: 1 1 100%; }
.answer .select { flex: 1; }
.bot-pick { display: flex; align-items: center; gap: 10px; }

/* Notes */
.note { display: flex; gap: 8px; padding: 9px 10px; border-radius: var(--radius); font-size: 12px; align-items: flex-start; }
.note .icon { margin-top: 1px; }
.note-info { background: var(--muted); }
.note-ok { background: color-mix(in srgb, var(--ok) var(--tint), transparent); }
.note-warn { background: color-mix(in srgb, var(--warn) var(--tint), transparent); }
.note-warn .icon { color: var(--warn); }
.note-danger { background: color-mix(in srgb, var(--bad) var(--tint), transparent); }
.note-danger .icon { color: var(--bad); }

/* How-to steps */
.howto { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; }
.howto li::marker { color: var(--muted-fg); font-weight: 600; }

/* Pairing */
.pair { display: flex; flex-direction: column; align-items: center; gap: 12px; }
.qr { width: 216px; height: 216px; padding: 8px; background: #fff; border-radius: var(--radius); border: 1px solid var(--border); display: grid; place-items: center; }
.qr svg { width: 200px; height: 200px; }
.qr-wait { background: var(--muted); display: flex; flex-direction: column; justify-content: center; gap: 8px; color: var(--muted-fg); }
.pair-code { font-size: 26px; letter-spacing: .18em; font-weight: 600; padding: 10px 16px; border-radius: var(--radius); background: var(--muted); }

/* Disclosure */
.more { border: 1px solid var(--border); border-radius: calc(var(--radius) + 2px); }
.more > summary { cursor: pointer; list-style: none; display: flex; align-items: center; gap: 8px; padding: 10px 12px; font-weight: 500; color: var(--muted-fg); }
.more > summary::-webkit-details-marker { display: none; }
.more > summary::after { content: ''; margin-left: auto; width: 6px; height: 6px; border-right: 1.5px solid; border-bottom: 1.5px solid; transform: rotate(-45deg); transition: transform .15s; }
.more[open] > summary::after { transform: rotate(45deg); }
.more[open] > summary { color: var(--fg); }
.more > .stack { padding: 0 12px 12px; }
.more > summary:focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; border-radius: inherit; }

/* Requests and invites */
.person { align-items: center; }
.person strong, .check-row strong { overflow-wrap: anywhere; }
.id-copy { font-size: 11.5px; color: var(--muted-fg); font-weight: 400; }
.id-copy:hover { color: var(--fg); }
.request { cursor: default; align-items: flex-start; }
.request .grow { gap: 2px; }
.preview { color: var(--fg); font-style: italic; overflow-wrap: anywhere; }
.count-warn { background: color-mix(in srgb, var(--warn) var(--tint), transparent); color: var(--warn); }
.tab-count { position: absolute; left: calc(100% - 3px); top: -6px; min-width: 15px; height: 15px; padding: 0 4px; border-radius: 999px; background: var(--warn); color: #fff; font-size: 9.5px; font-weight: 700; display: grid; place-items: center; box-shadow: 0 0 0 2px var(--muted); }
.tab.is-on .tab-count { box-shadow: 0 0 0 2px var(--card); }
.invite { display: flex; flex-direction: column; align-items: center; gap: 8px; }
.invite .secret-out { align-self: stretch; }

/* Required steps */
.card-warn { border-color: color-mix(in srgb, var(--warn) 55%, var(--border)); background: color-mix(in srgb, var(--warn) 6%, var(--card)); }
.card-warn .card-head h3 .icon { color: var(--warn); }
.danger-link { color: var(--bad); gap: 6px; }

/* Confirmation */
.modal-back { position: fixed; inset: 0; z-index: 10; background: rgb(0 0 0 / .45); display: grid; place-items: center; padding: 16px; }
.modal { background: var(--card); color: var(--card-fg); border: 1px solid var(--border); border-radius: calc(var(--radius) + 4px); padding: 16px; max-width: 420px; width: 100%; box-shadow: 0 16px 48px rgb(0 0 0 / .35); display: flex; flex-direction: column; gap: 10px; }
.modal h2 { font-size: 15px; display: flex; align-items: center; gap: 8px; }
.modal h2 .icon { color: var(--bad); }
.list-plain { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; font-size: 12.5px; }
.row.end { justify-content: flex-end; }

/* Reviewing a connector */
.command { display: block; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius); overflow-wrap: anywhere; white-space: pre-wrap; }
.path { overflow-wrap: anywhere; }
.trust { align-items: flex-start; flex-wrap: nowrap; }
.trust input, .check-row input { accent-color: var(--primary); }
.trust input { margin: 2px 0 0; width: 15px; height: 15px; flex: none; }
.job { display: flex; align-items: center; gap: 10px; padding: 8px 10px; }
.job-line { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 220px; }
.output { margin: 0; max-height: 180px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
.said { margin-top: 4px; overflow-wrap: anywhere; }
.card-extra { display: inline-flex; align-items: center; gap: 8px; }

/* Toast */
.toast {
  flex: none; align-self: center; width: calc(100% - 20px); max-width: 420px; margin: 10px 0 6px;
  display: flex; align-items: center; gap: 8px; padding: 9px 8px 9px 12px;
  border-radius: calc(var(--radius) + 2px); background: var(--card); border: 1px solid var(--border); box-shadow: 0 8px 24px rgb(0 0 0 / .22);
  animation: toast-enter .18s ease-out;
}
.toast .grow { max-height: min(28dvh, 8rem); overflow: auto; overflow-wrap: anywhere; }
.toast-success > .icon { color: var(--ok); }
.toast-danger { border-color: color-mix(in srgb, var(--bad) 50%, var(--border)); }
.toast-danger > .icon { color: var(--bad); }
@keyframes toast-enter { from { transform: translateY(-8px); opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .toast { animation: none; } }
.skeleton { border-radius: calc(var(--radius) + 2px); background: linear-gradient(90deg, var(--muted), color-mix(in srgb, var(--muted) 55%, var(--bg)), var(--muted)); background-size: 200% 100%; animation: shimmer 1.4s infinite; }
@keyframes shimmer { to { background-position: -200% 0; } }
`

// The status page `bp daemon` serves at /. One self-contained file, read-only: it polls /state and draws the
// databases as a family tree, each one's idle timer, its points on a timeline, and what the daemon did lately.
// It loads nothing from elsewhere, so it works through an SSH tunnel with no internet.

export const STATUS_PAGE = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Branchpoint</title>
<style>
:root {
  --bg: #f7f6f3; --card: #ffffff; --tile: #efede7; --text: #1f1e1c; --muted: #6b6a65; --faint: #9a9890;
  --line: rgba(0,0,0,.09); --line-strong: rgba(0,0,0,.16);
  --run-bg: #eaf3de; --run: #3b6d11; --sleep-bg: #e6f1fb; --sleep: #185fa5; --off-bg: #f1efe8; --off: #5f5e5a;
  --bar: #ef9f27; --bar-bg: #efede7;
  --k-rolling: #b4b2a9; --k-branch: #7f77dd; --k-manual: #1d9e75; --k-pre-restore: #d85a30; --k-other: #888780;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #1a1a19; --card: #242422; --tile: #2c2c2a; --text: #ecebe6; --muted: #a9a79f; --faint: #77756e;
    --line: rgba(255,255,255,.09); --line-strong: rgba(255,255,255,.18);
    --run-bg: #27500a; --run: #c0dd97; --sleep-bg: #0c447c; --sleep: #b5d4f4; --off-bg: #444441; --off: #d3d1c7;
    --bar-bg: #3a3a37; --k-rolling: #5f5e5a;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1040px; margin: 0 auto; padding: 24px 16px 48px; }
header { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; margin-bottom: 20px; }
h1 { font-size: 20px; font-weight: 500; margin: 0; }
h2 { font-size: 13px; font-weight: 500; color: var(--muted); margin: 0 0 10px; }
.sub { color: var(--muted); font-size: 13px; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 16px; }
.tile { background: var(--tile); border-radius: 8px; padding: 14px 16px; }
.tile .label { font-size: 13px; color: var(--muted); }
.tile .value { font-size: 24px; font-weight: 500; }
.tile .value small { font-size: 13px; font-weight: 400; color: var(--muted); margin-left: 6px; }
.card { background: var(--card); border: .5px solid var(--line-strong); border-radius: 12px; margin-bottom: 16px; overflow: hidden; }
.pad { padding: 14px 16px; }
.row { display: grid; grid-template-columns: minmax(0, 2.2fr) 104px 74px minmax(0, 1.8fr) 80px; gap: 12px; align-items: center; padding: 10px 16px; border-top: .5px solid var(--line); cursor: pointer; }
.row.head { border-top: none; color: var(--muted); font-size: 12px; cursor: default; }
.row:not(.head):hover { background: var(--tile); }
.row.selected { box-shadow: inset 3px 0 0 var(--k-branch); }
.name { font-weight: 500; display: flex; align-items: center; gap: 6px; min-width: 0; }
.name svg { flex: none; color: var(--muted); }
.detail { font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mono { font-family: var(--mono); font-size: 12px; }
.pill { font-size: 12px; padding: 2px 9px; border-radius: 8px; display: inline-block; }
.pill.running { background: var(--run-bg); color: var(--run); }
.pill.hibernated { background: var(--sleep-bg); color: var(--sleep); }
.pill.other { background: var(--off-bg); color: var(--off); }
.bar { height: 6px; border-radius: 3px; background: var(--bar-bg); overflow: hidden; }
.bar span { display: block; height: 100%; background: var(--bar); border-radius: 3px; transition: width .8s linear; }
.why { font-size: 12px; color: var(--muted); }
.timeline { position: relative; height: 34px; margin: 6px 4px 2px; }
.timeline .axis { position: absolute; left: 0; right: 0; top: 16px; height: 1px; background: var(--line-strong); }
.timeline .dot { position: absolute; border-radius: 50%; transform: translate(-50%, -50%); top: 16px; }
.ticks { display: flex; justify-content: space-between; font-size: 11px; color: var(--faint); }
.legend { display: flex; gap: 16px; flex-wrap: wrap; font-size: 12px; color: var(--muted); margin-top: 10px; }
.legend i { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 6px; vertical-align: 0; }
.windows { margin-left: auto; display: flex; gap: 4px; }
button { font: inherit; font-size: 12px; color: var(--text); background: transparent; border: .5px solid var(--line-strong); border-radius: 8px; padding: 3px 10px; cursor: pointer; }
button.on { background: var(--tile); }
.events div { padding: 6px 16px; border-top: .5px solid var(--line); font-size: 13px; }
.events div:first-child { border-top: none; }
.events .t { color: var(--faint); margin-right: 10px; }
.events b { font-weight: 500; }
.empty { padding: 24px 16px; color: var(--muted); }
.error { color: #a32d2d; }
@media (max-width: 720px) {
  .row { grid-template-columns: minmax(0, 1fr) 96px; }
  .row > :nth-child(3), .row > :nth-child(5) { display: none; }
  .row > :nth-child(4) { grid-column: 1 / -1; }
}
</style>
</head>
<body>
<main>
  <header>
    <h1>Branchpoint</h1>
    <span class="sub" id="updated">connecting</span>
  </header>
  <section class="tiles" id="tiles"></section>
  <section class="card" id="databases"></section>
  <section class="card pad">
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:4px">
      <h2 id="timeline-title" style="margin:0">Points</h2>
      <div class="windows" id="windows"></div>
    </div>
    <div class="timeline" id="timeline"><div class="axis"></div></div>
    <div class="ticks" id="ticks"></div>
    <div class="legend">
      <span><i style="background:var(--k-rolling)"></i>rolling</span>
      <span><i style="background:var(--k-branch)"></i>branch</span>
      <span><i style="background:var(--k-manual)"></i>manual</span>
      <span><i style="background:var(--k-pre-restore)"></i>before a restore</span>
      <span><i style="background:transparent;border:2px solid var(--text);width:11px;height:11px"></i>pinned</span>
    </div>
  </section>
  <section class="card">
    <div class="pad" style="padding-bottom:4px"><h2>What the daemon did</h2></div>
    <div class="events" id="events"></div>
  </section>
</main>
<script>
"use strict";
const windows = [["1h", 3600e3], ["24h", 86400e3], ["7d", 7 * 86400e3]];
let state = null, skew = 0, selected = null, span = 3600e3, failing = false;

function h(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (key === "style") node.style.cssText = value;
    else if (key === "onclick") node.onclick = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) if (child != null && child !== false) node.append(child instanceof Node ? child : String(child));
  return node;
}
function svg(path) {
  const ns = "http://www.w3.org/2000/svg";
  const node = document.createElementNS(ns, "svg");
  node.setAttribute("width", "15"); node.setAttribute("height", "15"); node.setAttribute("viewBox", "0 0 24 24");
  node.setAttribute("fill", "none"); node.setAttribute("stroke", "currentColor"); node.setAttribute("stroke-width", "1.8");
  node.setAttribute("stroke-linecap", "round"); node.setAttribute("stroke-linejoin", "round"); node.setAttribute("aria-hidden", "true");
  for (const d of path) { const p = document.createElementNS(ns, "path"); p.setAttribute("d", d); node.append(p); }
  return node;
}
const icons = {
  db: ["M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z", "M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6", "M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"],
  branch: ["M7 4v12", "M7 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4z", "M17 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4z", "M17 8c0 5-10 3-10 8"],
};
const now = () => Date.now() + skew;
function ago(ms) {
  if (ms == null || !isFinite(ms)) return "-";
  ms = Math.max(0, ms);
  if (ms < 60e3) return Math.round(ms / 1e3) + "s";
  if (ms < 3600e3) { const m = Math.floor(ms / 60e3), s = Math.round((ms % 60e3) / 1e3); return m + "m " + String(s).padStart(2, "0") + "s"; }
  if (ms < 86400e3) return (ms / 3600e3).toFixed(1) + "h";
  return (ms / 86400e3).toFixed(1) + "d";
}
function short(ms) { return ms == null ? "never" : ms % 3600e3 === 0 ? ms / 3600e3 + "h" : ms % 60e3 === 0 ? ms / 60e3 + "m" : Math.round(ms / 1e3) + "s"; }
function clock(at) { return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }); }
function size(bytes) { return bytes >= 1073741824 ? (bytes / 1073741824).toFixed(bytes % 1073741824 ? 1 : 0) + " GiB" : Math.round(bytes / 1048576) + " MiB"; }

function ordered(list) {
  const byParent = new Map();
  for (const db of list) {
    const parent = list.some((other) => other.name === db.parent) ? db.parent : null;
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(db);
  }
  const out = [];
  const walk = (parent, depth) => {
    for (const db of (byParent.get(parent) || []).sort((a, b) => a.made - b.made)) { out.push([db, depth]); walk(db.name, depth + 1); }
  };
  walk(null, 0);
  return out;
}

function idleState(db) {
  if (db.phase === "hibernated") return { share: null, text: "asleep " + ago(db.asleepSince == null ? null : now() - db.asleepSince) + ", a connection wakes it" };
  if (db.phase !== "running") return { share: null, text: db.phase };
  if (db.idleAfterMs == null) return { share: null, text: "never sleeps" };
  if (db.sessions === 0 && db.idleForMs != null) {
    const idle = db.idleForMs + (now() - state.at);
    const share = Math.min(1, idle / db.idleAfterMs);
    const held = state.minAwakeMs && db.awakeSince && now() - db.awakeSince < state.minAwakeMs;
    return { share, text: ago(Math.min(idle, db.idleAfterMs)) + " of " + short(db.idleAfterMs) + (held ? ", just woke" : share >= 1 ? ", sleeping at the next tick" : "") };
  }
  return { share: null, text: db.sessions == null ? db.why || "agent not answering" : "busy: " + db.sessions + " session" + (db.sessions === 1 ? "" : "s") + (db.activeQueries ? ", " + db.activeQueries + " running" : "") };
}

function detail(db) {
  const parts = [];
  if (db.parent) parts.push("from " + db.parent + " at " + clock(db.made));
  if (db.fork) parts.push("fork safe in " + db.fork.tookMs + " ms, " + db.fork.ended + " ended, " + db.fork.rolledBack + " rolled back");
  if (db.pg.lsn) parts.push(db.pg.lsn);
  if (db.host) parts.push(db.host);
  parts.push(db.cpus + " vCPU, " + size(db.memory));
  return parts.join("  ·  ");
}

// The page is redrawn every second, so what is on it is changed in place, never rebuilt: an element under the pointer
// stays the same element, and clicks and tooltips are not lost to a redraw.
function set(node, text) { if (node.textContent !== text) node.textContent = text; }

function drawTiles() {
  const list = state.databases;
  const asleep = list.filter((db) => db.phase === "hibernated").length;
  const sessions = list.reduce((sum, db) => sum + (db.sessions || 0), 0);
  const points = list.reduce((sum, db) => sum + db.history.length, 0);
  const sleeps = list.reduce((sum, db) => sum + db.hibernations, 0), wakes = list.reduce((sum, db) => sum + db.wakes, 0);
  const tile = (label, value, small) => h("div", { class: "tile" }, h("div", { class: "label" }, label), h("div", { class: "value" }, value, small ? h("small", {}, small) : null));
  document.getElementById("tiles").replaceChildren(
    tile("Databases", list.length, (list.length - asleep) + " awake, " + asleep + " asleep"),
    tile("Client sessions", sessions),
    tile("Points kept", points, "last 7 days"),
    tile("Sleeps / wakes", sleeps + " / " + wakes, "since the daemon started"));
}

const rows = new Map();
let head = null, emptyNote = null;
function rowFor(db) {
  let r = rows.get(db.name);
  if (r) return r;
  const name = db.name;
  r = { icon: h("span", { style: "display:inline-flex" }), name: h("span"), detail: h("div", { class: "detail" }), pill: h("span", { class: "pill" }),
    sessions: h("span"), fill: h("span"), why: h("span", { class: "why" }), cache: h("span"), kind: null };
  r.bar = h("div", { class: "bar" }, r.fill);
  r.indent = h("div", { style: "min-width:0" }, h("div", { class: "name" }, r.icon, r.name), r.detail);
  r.row = h("div", { class: "row", onclick: () => { selected = name; draw(); } }, r.indent, h("span", {}, r.pill), r.sessions, h("div", {}, r.bar, r.why), r.cache);
  rows.set(name, r);
  return r;
}

function drawDatabases() {
  const box = document.getElementById("databases");
  const list = ordered(state.databases);
  for (const name of [...rows.keys()]) if (!state.databases.some((db) => db.name === name)) rows.delete(name);
  if (!list.length) {
    emptyNote = emptyNote || h("div", { class: "empty" }, "No databases yet. Make one with: bp create main");
    if (box.childNodes.length !== 1 || box.firstChild !== emptyNote) box.replaceChildren(emptyNote);
    return;
  }
  if (!selected || !state.databases.some((db) => db.name === selected)) selected = list[0][0].name;
  head = head || h("div", { class: "row head" }, h("span", {}, "Database"), h("span", {}, "Phase"), h("span", {}, "Sessions"), h("span", {}, "Idle, then sleep"), h("span", {}, "Cache hit"));
  const wanted = [head];
  for (const [db, depth] of list) {
    const r = rowFor(db);
    const kind = depth ? "branch" : "db";
    if (r.kind !== kind) { r.icon.replaceChildren(svg(icons[kind])); r.kind = kind; }
    r.indent.style.paddingLeft = depth * 22 + "px";
    const className = "row" + (db.name === selected ? " selected" : "");
    if (r.row.className !== className) r.row.className = className;
    set(r.name, db.name);
    const text = detail(db);
    set(r.detail, text);
    r.detail.title = text;
    set(r.pill, db.phase);
    r.pill.className = "pill " + (db.phase === "running" || db.phase === "hibernated" ? db.phase : "other");
    set(r.sessions, db.sessions == null ? "-" : String(db.sessions));
    const idle = idleState(db);
    r.bar.style.display = idle.share == null ? "none" : "";
    if (idle.share != null) r.fill.style.width = (idle.share * 100).toFixed(1) + "%";
    set(r.why, idle.text);
    set(r.cache, db.cacheRatio == null ? "-" : (db.cacheRatio * 100).toFixed(1) + "%");
    wanted.push(r.row);
  }
  const same = box.childNodes.length === wanted.length && wanted.every((node, index) => box.childNodes[index] === node);
  if (!same) box.replaceChildren(...wanted);
}

const dots = new Map();
const colors = { rolling: "var(--k-rolling)", branch: "var(--k-branch)", torture: "var(--k-branch)", bench: "var(--k-branch)", manual: "var(--k-manual)", "pre-restore": "var(--k-pre-restore)" };
let buttons = null, ticks = null;
function drawTimeline() {
  const db = state.databases.find((one) => one.name === selected);
  set(document.getElementById("timeline-title"), db ? "Points of " + db.name + (db.keep ? ", kept " + db.keep : "") : "Points");
  if (!buttons) {
    buttons = windows.map(([label, ms]) => h("button", { onclick: () => { span = ms; draw(); } }, label));
    document.getElementById("windows").replaceChildren(...buttons);
  }
  buttons.forEach((button, index) => { button.className = windows[index][1] === span ? "on" : ""; });
  const end = now(), start = end - span;
  const box = document.getElementById("timeline");
  const shown = (db ? db.history : []).filter((point) => point.at >= start);
  const keep = new Set();
  for (const point of shown) {
    const key = db.name + " " + point.id;
    keep.add(key);
    let dot = dots.get(key);
    if (!dot) {
      const px = point.kind === "rolling" ? 7 : 11;
      dot = h("span", { class: "dot" });
      Object.assign(dot.style, { width: px + "px", height: px + "px" });
      dots.set(key, dot);
      box.append(dot);
    }
    dot.style.left = (((point.at - start) / span) * 100).toFixed(2) + "%";
    dot.style.background = colors[point.kind] || "var(--k-other)";
    dot.style.boxShadow = point.pinned ? "0 0 0 2px var(--card), 0 0 0 3.5px var(--text)" : "";
    dot.title = clock(point.at) + "  " + point.kind + (point.lsn ? "  " + point.lsn : "") + (point.pinned ? "  pinned" : "") + "\\n" + point.id;
  }
  for (const [key, dot] of dots) if (!keep.has(key)) { dot.remove(); dots.delete(key); }
  if (!ticks) { ticks = [h("span"), h("span"), h("span")]; document.getElementById("ticks").replaceChildren(...ticks); }
  const label = (at) => span > 86400e3 ? new Date(at).toLocaleDateString([], { month: "short", day: "numeric" }) : clock(at).slice(0, 5);
  set(ticks[0], label(start));
  set(ticks[1], shown.length + " point" + (shown.length === 1 ? "" : "s"));
  set(ticks[2], label(end) + " now");
}

let drawnEvents = "";
function drawEvents() {
  const list = state.events.slice(0, 30);
  const signature = list.length + " " + (list[0] ? list[0].at + list[0].text : "");
  if (signature === drawnEvents) return;
  drawnEvents = signature;
  document.getElementById("events").replaceChildren(...(list.length ? list.map((event) =>
    h("div", {}, h("span", { class: "t mono" }, clock(event.at)), event.db ? h("b", {}, event.db + " ") : null, event.text)) : [h("div", { class: "why" }, "Nothing yet.")]));
}

function draw() {
  if (!state) return;
  const age = Date.now() + skew - state.at;
  const updated = document.getElementById("updated");
  updated.className = failing ? "sub error" : "sub";
  set(updated, (failing ? "daemon not answering, last seen " : "updated ") + ago(age) + " ago, every " + short(state.tickMs) + (state.dryRun ? ", dry run: it acts on nothing" : ""));
  drawTiles(); drawDatabases(); drawTimeline(); drawEvents();
}

async function poll() {
  try {
    const response = await fetch("state", { cache: "no-store" });
    if (!response.ok) throw new Error(response.status);
    state = await response.json();
    skew = state.at - Date.now();
    failing = false;
  } catch (error) {
    failing = true;
    if (!state) document.getElementById("updated").textContent = "cannot reach the daemon";
  }
  draw();
}
poll();
setInterval(poll, 2000);
setInterval(draw, 1000);
</script>
</body>
</html>
`;

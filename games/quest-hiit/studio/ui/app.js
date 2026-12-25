// Track Studio entry: loads core, builds the store and every panel, wires the
// top bar, toolbar, transport and keyboard. window.studio is the handle the
// smoke test (test_ui/smoke.mjs) drives.

import { loadCore, sectionsOf } from "./core.js";
import { createStore, DIFFS } from "./store.js";
import { createTimeline } from "./timeline.js";
import { createPreview } from "./preview.js";
import { createPlay } from "./play.js";
import { createLibrary } from "./library.js";
import { createImport } from "./importer.js";
import { createArrange } from "./arrange.js";
import { createTune, fmtTime } from "./tune.js";
import * as saver from "./save.js";
import * as storage from "./storage.js";
import { h, clear, $, status } from "./dom.js";
import { NAMES, GESTURE_KEYS, shortName } from "./gestures_ui.js";

const core = await loadCore();
const store = createStore(core);

// ------------------------------------------------------------------ tabs
const tabs = [...document.querySelectorAll("#tabs button")];
function showTab(name) {
  for (const b of tabs) b.classList.toggle("on", b.dataset.tab === name);
  for (const p of document.querySelectorAll(".panel")) p.classList.toggle("on", p.dataset.panel === name);
  localStorage.setItem("qh-studio-tab", name);
}
tabs.forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
const panel = (n) => document.querySelector(`.panel[data-panel=${n}]`);

// -------------------------------------------------------------- timeline
const selInfo = $("#sel-info");
const timeline = createTimeline(store, $("#timeline"), {
  onSeek: (sec) => preview.seek(sec),
  onLoop: (l) => preview.setLoopTicks(l),
  onSelect: (e) => {
    selInfo.textContent = e
      ? `${NAMES[e.gesture]} @ tick ${e.tick} · sound ${e.sound} · vel ${e.vel}${e.vel >= 100 ? " (accent)" : ""}${e.locked ? " · locked" : ""}`
      : "click a lane to add · drag to move · Shift-drag ruler to loop";
  },
});

// --------------------------------------------------------------- preview
const tpPlay = $("#tp-play"), tpTime = $("#tp-time"), tpRender = $("#tp-render");
const preview = createPreview(store, timeline, {
  onState: () => {
    tpPlay.textContent = preview.playing ? "❚❚" : "▶";
    tpRender.textContent = preview.error ? "render error: " + preview.error
      : preview.rendering ? "rendering…"
      : preview.backing ? `audio ${fmtTime(preview.duration())} · ${preview.lastMs.backing.toFixed(0)}+${preview.lastMs.gestures.toFixed(0)} ms` : "";
    for (const b of document.querySelectorAll("[data-stem]")) b.classList.toggle("on", preview.stems[b.dataset.stem][b.dataset.act]);
    $("#tp-metro").classList.toggle("on", preview.metronome);
    $("#tp-loop").classList.toggle("on", !!preview.loop);
  },
  onTime: (t) => { tpTime.textContent = fmtTime(t); },
});
tpPlay.addEventListener("click", () => preview.toggle());
$("#tp-stop").addEventListener("click", () => { preview.stop(); tpTime.textContent = fmtTime(0); });
$("#tp-metro").addEventListener("click", () => { preview.metronome = !preview.metronome; preview.applyGains(); });
$("#tp-loop").addEventListener("click", () => {
  if (preview.loop) { timeline.setLoop(null); preview.setLoopTicks(null); } else loopSection();
});
for (const b of document.querySelectorAll("[data-stem]")) {
  b.addEventListener("click", () => {
    const st = preview.stems[b.dataset.stem];
    st[b.dataset.act] = !st[b.dataset.act];
    preview.applyGains();
  });
}
const quality = $("#tp-quality");
const applyQuality = () => { const [sr, ch] = quality.value.split(":").map(Number); preview.setQuality(sr, ch); };
quality.addEventListener("change", applyQuality);
// The preview render is also what the game gets: a recording needs its hats, and costs nothing to "render".
store.on("open", (doc) => { if (core.audioFile(doc.project) && quality.value !== "44100:2") { quality.value = "44100:2"; applyQuality(); } });

function loopSection() {
  const s = sectionsOf(store.build?.arrangement, store.project)[store.section];
  if (!s) return;
  const l = { start: s.start, end: s.end };
  timeline.setLoop(l);
  preview.setLoopTicks(l);
}

// ------------------------------------------------------------------ game
const play = createPlay(store, preview, timeline, {
  pane: $("#game-pane"), host: $("#game-host"), status: $("#game-status"), record: $("#game-record"),
});
$("#btn-play").addEventListener("click", () => play.open("pane"));
$("#btn-play-win").addEventListener("click", () => play.open("window"));
$("#game-resend").addEventListener("click", () => play.resend());
$("#game-close").addEventListener("click", () => play.close());

// ---------------------------------------------------------------- panels
const library = createLibrary(store, panel("library"), { onOpened: () => { showTab("arrange"); setTimeout(() => timeline.fit(), 50); } });
const arrange = createArrange(store, panel("arrange"));
const importer = createImport(store, panel("import"), {
  onOpened: () => { showTab("arrange"); setTimeout(() => timeline.fit(), 50); library.refresh(); },
  onShow: () => showTab("import"),
  analyze: (channels, rate, opts) => preview.analyze(channels, rate, opts),
  stackLoop: (entry, i) => arrange.stackLoop(entry, i),
});
const tune = createTune(store, panel("tune"), { reveal: (tick) => { timeline.reveal(tick); } });

clear(panel("help"),
  h("h3", "Timeline"),
  keys([
    ["click empty lane", "add that gesture (snapped)"], ["click event", "select"], ["drag event", "move (and to another lane = change gesture)"],
    ["Delete / Backspace", "remove selected"], ["A", "toggle accent"], ["← →", "nudge selected by one snap (or scroll)"],
    ["↑ ↓", "selected to the lane above / below"], [GESTURE_KEYS.join(" "), "change selected to gesture 1–14"],
    ["Esc", "deselect"], ["wheel / Shift+wheel", "scroll"], ["Ctrl+wheel, + −", "zoom"], ["F", "fit whole track"],
    ["click ruler", "seek"], ["Shift-drag ruler", "set loop range"], ["click section band", "select section"],
  ]),
  h("h3", "Everywhere"),
  keys([
    ["Space", "play / pause preview"], ["Home", "stop, back to start"], ["K", "metronome"], ["L", "loop selected section / clear loop"],
    ["E N H", "difficulty easy / normal / hard"], ["Q W", "snap coarser / finer"], ["R", "re-roll seed"],
    ["P", "play in game"], ["Ctrl+Z / Ctrl+Shift+Z, Ctrl+Y", "undo / redo"], ["Ctrl+S", "save"], ["Alt+1…5", "panels"], ["[ ]", "with nothing selected: previous / next section"],
  ]),
  h("h3", "Lanes"),
  h("div", NAMES.map((n, i) => h("div.muted", `${GESTURE_KEYS[i]}  ${n}`))));

function keys(rows) {
  return h("table.keys", rows.map(([k, v]) => h("tr", h("td", h("kbd", k)), h("td", v))));
}

// --------------------------------------------------------------- toolbar
const diffBtns = [...document.querySelectorAll("[data-diff]")];
diffBtns.forEach((b) => b.addEventListener("click", () => store.setDiff(b.dataset.diff)));
store.on("diff", (d) => { diffBtns.forEach((b) => b.classList.toggle("on", b.dataset.diff === d)); updateEditCount(); });
diffBtns.forEach((b) => b.classList.toggle("on", b.dataset.diff === store.diff));
const snapSel = $("#snap");
snapSel.addEventListener("change", () => timeline.setSnap(Number(snapSel.value)));
$("#zoom-in").addEventListener("click", () => timeline.zoom(1.25));
$("#zoom-out").addEventListener("click", () => timeline.zoom(0.8));
$("#zoom-fit").addEventListener("click", () => timeline.fit());

function clearSectionEdits(i = store.section, diff = store.diff) {
  const s = sectionsOf(store.build?.arrangement, store.project)[i];
  if (!s) return 0;
  const inside = (t) => t !== undefined && t >= s.start && t < s.end;
  let removed = 0;
  store.change((p) => {
    const before = p.edits[diff].length;
    p.edits[diff] = p.edits[diff].filter((e) => !(inside(e.tick) || inside(e.to_tick)));
    removed = before - p.edits[diff].length;
  }, { label: "clear section edits", immediate: true });
  status(`Cleared ${removed} edit(s) in section ${i + 1} (${diff})`);
  return removed;
}
$("#btn-clear-section").addEventListener("click", () => clearSectionEdits());

function updateEditCount() {
  const p = store.project;
  $("#edit-count").textContent = p ? `edits: ${DIFFS.map((d) => `${d[0].toUpperCase()}${p.edits[d].length}`).join(" ")}` : "";
}

// --------------------------------------------------------------- top bar
const undoBtn = $("#btn-undo"), redoBtn = $("#btn-redo");
function updateTop() {
  const d = store.doc;
  $("#doc-title").textContent = d ? `${d.project.meta.title || d.project.meta.id}  ·  ${d.project.meta.id}` : "no project";
  const origin = $("#doc-origin");
  origin.textContent = d ? { repo: "tracks/", user: "browser", new: "unsaved" }[d.origin] || d.origin : "";
  $("#dirty").classList.toggle("on", !!store.dirty);
  undoBtn.disabled = !store.undoStack.length;
  redoBtn.disabled = !store.redoStack.length;
  updateEditCount();
  const st = tune.stats();
  $("#tp-stats").textContent = st ? st.rows.map((r) => `${r.d} ${r.n} (${r.pm.toFixed(0)}/min)`).join(" · ") + (store.buildError ? "  ·  BUILD ERROR" : "") : "";
}
store.on("project", updateTop);
store.on("build", updateTop);
store.on("open", updateTop);
undoBtn.addEventListener("click", () => store.undo());
redoBtn.addEventListener("click", () => store.redo());

async function doSave() {
  if (!store.doc) return;
  try {
    status("Saving…");
    const r = await saver.save(store, preview);
    const where = r.where === "repo" ? `Saved to tracks/${store.project.meta.id}/ (${r.results.length} files)` : "Saved in this browser (no dev server) — use Zip to export";
    if (r.chart) status(where, "good");
    else status(where + ` — studio.json only, no chart: ${store.buildError || store.core.problems(store.project).join("; ")}`, "warn");
    library.refresh();
    updateTop();
    return r;
  } catch (e) {
    status(e.message, "error");
    throw e;
  }
}
$("#btn-save").addEventListener("click", () => doSave().catch(() => {}));
$("#btn-zip").addEventListener("click", async () => {
  try { status("Zipping…"); await saver.downloadZip(store, preview); status("Zip downloaded", "good"); } catch (e) { status(e.message, "error"); }
});

const badge = $("#core-badge");
badge.textContent = core.isFake ? "core: stand-in" : "core";
badge.className = "badge " + (core.isFake ? "warn" : "good");
badge.title = core.isFake ? "studio/core/ failed to load, using ui/fake_core.js: " + core.error : "studio/core/ loaded";
if (core.isFake) {
  const b = $("#banner");
  b.hidden = false;
  b.textContent = "studio/core/ didn't load — running on stand-in fakes (output is not real charts). " + core.error;
}

// -------------------------------------------------------------- keyboard
const typing = (el) => el && (el.tagName === "INPUT" && !["checkbox", "range", "button", "radio"].includes(el.type) || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
window.addEventListener("keydown", (ev) => {
  const mod = ev.ctrlKey || ev.metaKey;
  if (mod && (ev.key === "z" || ev.key === "Z")) { ev.preventDefault(); ev.shiftKey ? store.redo() : store.undo(); return; }
  if (mod && (ev.key === "y" || ev.key === "Y")) { ev.preventDefault(); store.redo(); return; }
  if (mod && (ev.key === "s" || ev.key === "S")) { ev.preventDefault(); doSave().catch(() => {}); return; }
  if (ev.altKey && /^[1-5]$/.test(ev.key)) { ev.preventDefault(); showTab(tabs[Number(ev.key) - 1].dataset.tab); return; }
  if (typing(document.activeElement) || mod || ev.altKey) return;
  if (!store.doc) return;
  const k = ev.key;
  if (k === " ") { ev.preventDefault(); preview.toggle(); return; }
  if (k === "Home") { preview.stop(); timeline.state.scroll = 0; timeline.draw(); return; }
  if (timeline.selected()) { if (timeline.onKey(ev)) return; }
  switch (k) {
    case "e": case "E": store.setDiff("easy"); return;
    case "n": case "N": store.setDiff("normal"); return;
    case "h": case "H": store.setDiff("hard"); return;
    case "k": case "K": $("#tp-metro").click(); return;
    case "l": case "L": $("#tp-loop").click(); return;
    case "r": case "R": tune.reroll(); return;
    case "p": case "P": play.open("pane"); return;
    case "f": case "F": timeline.fit(); return;
    case "?": showTab("help"); return;
    case "q": case "Q": stepSnap(-1); return;
    case "w": case "W": stepSnap(1); return;
    case "[": store.setSection(Math.max(0, store.section - 1)); return;
    case "]": store.setSection(Math.min(store.project.sections.length - 1, store.section + 1)); return;
  }
  timeline.onKey(ev);
});
function stepSnap(d) {
  const opts = [1, 2, 4];
  const i = Math.max(0, Math.min(2, opts.indexOf(timeline.state.snap) + d));
  snapSel.value = String(opts[i]);
  timeline.setSnap(opts[i]);
}

window.addEventListener("beforeunload", (e) => { if (store.dirty) { e.preventDefault(); e.returnValue = ""; } });

// ------------------------------------------------------------------ boot
showTab(localStorage.getItem("qh-studio-tab") || "library");
updateTop();
window.studio = { core, store, timeline, preview, play, library, importer, arrange, tune, saver, storage, clearSectionEdits, showTab, ready: true };
document.body.dataset.ready = "1";

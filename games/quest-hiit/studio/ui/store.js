// The open document and everything derived from it. Every change to the
// project goes through store.change(), which snapshots for undo and schedules
// a rebuild (buildTrack) — the timeline, stats and preview listen for "build".

import { debounce } from "./dom.js";

const UNDO_LIMIT = 300;
export const DIFFS = ["easy", "normal", "hard"];

export function createStore(core) {
  const listeners = new Map();
  const s = {
    core,
    doc: null,          // {id, origin: "repo"|"user"|"new", project, loops: Map<file, Uint8Array>}
    parsed: new Map(),  // file -> parsed midi (cache)
    build: null,        // buildTrack result
    buildError: null,
    metaProblems: [],   // validation problems in meta.* (build ran with placeholders)
    buildMs: 0,
    buildCount: 0,
    diff: "normal",
    section: 0,         // selected section index
    dirty: false,
    undoStack: [],
    redoStack: [],

    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => listeners.get(ev).delete(fn);
    },
    emit(ev, data) {
      for (const fn of listeners.get(ev) || []) {
        try { fn(data); } catch (e) { console.error(ev, e); }
      }
    },

    open(doc) {
      s.doc = { loops: new Map(), ...doc };
      ensureShape(s.doc.project);
      s.parsed = new Map();
      s.undoStack = [];
      s.redoStack = [];
      s.dirty = false;
      s.section = 0;
      s.emit("open", s.doc);
      s.emit("project", { reason: "open", structural: true });
      s.rebuildNow();
    },

    get project() { return s.doc && s.doc.project; },

    // fn mutates the project in place. opts.key coalesces a run of the same
    // change (slider drags) into one undo step.
    change(fn, opts = {}) {
      if (!s.doc) return;
      const before = JSON.stringify(s.doc.project);
      fn(s.doc.project);
      const after = JSON.stringify(s.doc.project);
      if (before === after) return;
      const top = s.undoStack[s.undoStack.length - 1];
      if (!(opts.key && top && top.key === opts.key && Date.now() - top.at < 1500)) {
        s.undoStack.push({ json: before, key: opts.key || null, label: opts.label || "", at: Date.now() });
        if (s.undoStack.length > UNDO_LIMIT) s.undoStack.shift();
      } else top.at = Date.now();
      s.redoStack = [];
      s.dirty = true;
      s.emit("project", { reason: opts.label || "change", structural: !!opts.structural });
      if (opts.immediate) s.rebuildNow(); else s.rebuildSoon();
    },

    undo() { step(s.undoStack, s.redoStack, "undo"); },
    redo() { step(s.redoStack, s.undoStack, "redo"); },

    addLoopFile(file, bytes) {
      s.doc.loops.set(file, bytes);
      s.parsed.delete(file);
      s.dirty = true;
    },

    loopFiles() {
      const m = new Map();
      for (const [file, bytes] of s.doc.loops) {
        if (!file.endsWith(".mid")) continue; // a recording
        if (!s.parsed.has(file)) {
          try { s.parsed.set(file, core.parseMidi(bytes)); } catch (e) { console.warn(file, e); continue; }
        }
        m.set(file, s.parsed.get(file));
      }
      return m;
    },

    rebuildNow() {
      rebuildSoon.cancel();
      if (!s.doc) return;
      const t0 = performance.now();
      const loops = s.loopFiles();
      s.metaProblems = [];
      try {
        s.build = core.buildTrack(s.doc.project, loops);
        s.buildError = null;
      } catch (e) {
        // Metadata problems (no credit for CC-BY, bad id) shouldn't stop you
        // editing: build with placeholder metadata for the timeline/preview,
        // and let save refuse the chart until they're fixed.
        const probs = e.problems || [];
        if (probs.length && probs.every((x) => String(x.path || "").startsWith("meta."))) {
          s.metaProblems = probs;
          try {
            const p = { ...s.doc.project, meta: { ...s.doc.project.meta, id: "draft", credit: s.doc.project.meta.credit || "(credit missing)" } };
            s.build = core.buildTrack(p, loops);
            s.buildError = null;
          } catch (e2) { s.buildError = e2.message || String(e2); }
        } else {
          console.warn("build:", e.message || e);
          s.buildError = e.message || String(e);
        }
      }
      s.buildMs = performance.now() - t0;
      s.buildCount++;
      s.emit("build", s.build);
    },
    rebuildSoon: null,

    // Edits for the current difficulty, appended in order (they replay after generation).
    edit(edit, label) {
      s.change((p) => {
        p.edits = p.edits || {};
        (p.edits[s.diff] = p.edits[s.diff] || []).push(edit);
      }, { label: label || "edit " + edit.op, immediate: true });
    },

    setDiff(d) { s.diff = d; s.emit("diff", d); },
    setSection(i) { s.section = i; s.emit("section", i); },
  };

  const rebuildSoon = debounce(() => s.rebuildNow(), 180);
  s.rebuildSoon = rebuildSoon;

  function step(from, to, label) {
    if (!from.length || !s.doc) return;
    const snap = from.pop();
    to.push({ json: JSON.stringify(s.doc.project), key: null, label: snap.label, at: 0 });
    s.doc.project = JSON.parse(snap.json);
    s.dirty = true;
    s.section = Math.min(s.section, Math.max(0, s.doc.project.sections.length - 1));
    s.emit("project", { reason: label, structural: true });
    s.rebuildNow();
  }

  return s;
}

// Fill anything an older or hand-written studio.json leaves out, so panels
// never have to guard.
export function ensureShape(p) {
  p.version = p.version || 1;
  p.meta = { id: "untitled", title: "", artist: "", license: "unknown", credit: "", source_url: "", ...(p.meta || {}) };
  p.ppq = p.ppq || 480;
  p.seed = p.seed ?? 1;
  p.sections = p.sections || [];
  for (const sec of p.sections) {
    sec.backing = sec.backing || { generated: [], loops: [] };
    sec.backing.generated = sec.backing.generated || [];
    sec.backing.loops = sec.backing.loops || [];
    sec.gesture_source = sec.gesture_source || "generated";
  }
  // params stay sparse (core merges defaults: project.js workoutParams /
  // sectionParams); the Tune panel shows effective values and writes overrides.
  p.params = p.params || {};
  p.edits = p.edits || {};
  for (const k of DIFFS) p.edits[k] = p.edits[k] || [];
  return p;
}

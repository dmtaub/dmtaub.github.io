// Import: recordings (WAV, MP3, ...) as a song whose drum sounds are detected
// (core audio.js, in the render worker); .mid files as a whole song (a new
// project) or as a loop (onto the project's loop shelf, then stacked into
// sections from Arrange). Also the track metadata + license form.

import { LICENSES, LOOP_ROLES, TRACK_ID_RE, encodeWav, importLoop, importSong, isAudioName, isExactAudio, parseMidi } from "./core.js";
import { h, clear, status, field, select, liveRender } from "./dom.js";
import { RECORDING_RATE, decodeAudio } from "./recording.js";

export const slug = (name) => (name.replace(/\.[^.]*$/, "").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "track").slice(0, 40);

export function createImport(store, el, hooks) {
  const pending = []; // [{name, bytes, midi, mode, info, error}]

  function parse(name, bytes) {
    try {
      const midi = parseMidi(bytes);
      const info = safe(() => importLoop(midi));
      return { name, bytes, midi, mode: info && info.bars <= 16 ? "loop" : "song", info, error: null };
    } catch (e) {
      return { name, bytes, midi: null, mode: "song", info: null, error: e.message };
    }
  }

  const imp = {
    async addFiles(fileList) {
      for (const f of fileList) {
        if (isAudioName(f.name)) {
          pending.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()), audio: true, mode: "song", error: null });
          continue;
        }
        if (!/\.midi?$/i.test(f.name)) { status(`${f.name}: not a MIDI or audio file`, "warn"); continue; }
        pending.push(parse(f.name, new Uint8Array(await f.arrayBuffer())));
      }
      render();
      hooks.onShow && hooks.onShow();
    },
    addBytes(name, bytes, mode) {
      const p = parse(name, bytes);
      if (mode) p.mode = mode;
      pending.push(p);
      render();
      return p;
    },
    // Whole song -> a new project. Returns the id.
    asSong(p, id) {
      id = idFor(p, id);
      const file = "loops/" + slug(p.name) + ".mid";
      const project = importSong(p.midi, { id, title: p.name.replace(/\.[^.]*$/, ""), file });
      return openImported(p, id, project, [[file, p.bytes]], "");
    },
    // Recording -> a new project that plays over it. Returns the id.
    async asRecording(p, id) {
      id = idFor(p, id);
      status(`Listening to ${p.name}…`);
      const channels = await decodeAudio(p.bytes).catch(() => { throw new Error(`this browser can't decode ${p.name}`); });
      const exact = isExactAudio(p.name);
      const audio = `loops/${id}${exact ? p.name.slice(p.name.lastIndexOf(".")).toLowerCase() : ".wav"}`;
      const file = `loops/${id}.mid`;
      const { project, midi, analysis } = await hooks.analyze(channels, RECORDING_RATE, { id, title: p.name.replace(/\.[^.]*$/, ""), file, audio });
      const bytes = exact ? p.bytes : encodeWav(channels, RECORDING_RATE);
      const n = analysis.onsets.filter((o) => o.kind !== "tone").length;
      return openImported(p, id, project, [[file, midi], [audio, bytes]], `: ${n} drum sounds, ${analysis.bpm.toFixed(1)} bpm`);
    },
    // Loop -> shelf of the open project. Returns the shelf entry.
    asLoop(p) {
      if (!store.doc) throw new Error("open or create a project first");
      let file = "loops/" + slug(p.name) + ".mid";
      for (let n = 2; store.doc.loops.has(file) && !sameBytes(store.doc.loops.get(file), p.bytes); n++) file = `loops/${slug(p.name)}_${n}.mid`;
      store.addLoopFile(file, p.bytes);
      const info = p.info || {};
      const entry = { file, name: p.name, role: info.role || "other", track: info.track ?? 0, bars: info.bars || null, bpm: info.bpm || null };
      store.change((pr) => {
        pr.loop_shelf = (pr.loop_shelf || []).filter((l) => l.file !== file);
        pr.loop_shelf.push(entry);
      }, { label: "add loop", structural: true });
      drop(p);
      status(`Loop ${file} on the shelf (${entry.role})`, "good");
      return entry;
    },
    render,
  };

  function openImported(p, id, project, files, found) {
    store.open({ id, origin: "new", project, loops: new Map(files) });
    store.dirty = true;
    drop(p);
    status(`Imported ${p.name} as ${id}${found}`, "good");
    hooks.onOpened?.();
    return id;
  }

  function drop(p) {
    const i = pending.indexOf(p);
    if (i >= 0) pending.splice(i, 1);
    render();
  }

  function recordingRow(p) {
    const go = h("button.primary", { on: { click: async () => {
      go.disabled = true;
      try { await imp.asRecording(p); } catch (e) { status(e.message, "error"); go.disabled = false; }
    } } }, "Import");
    return h("div.item", { style: { flexWrap: "wrap" } },
      h("div.name", h("div", p.name), h("div.sub", "recording: hits go on its drum sounds")),
      go, h("button", { on: { click: () => drop(p) } }, "✕"));
  }

  function pendingRow(p) {
    if (p.audio) return recordingRow(p);
    const info = p.info ? `${p.info.role || "?"} · ${p.info.bars ?? "?"} bars · ${p.info.bpm ? Math.round(p.info.bpm) + " bpm" : ""}` : "";
    return h("div.item", { style: { flexWrap: "wrap" } },
      h("div.name", h("div", p.name), h("div.sub", p.error ? "error: " + p.error : `${p.midi.tracks.length} tracks · ${info}`)),
      p.error ? null : select([["song", "Whole song"], ["loop", "Loop"]], p.mode, (v) => { p.mode = v; }),
      p.error ? null : h("button.primary", { on: { click: () => {
        try { p.mode === "song" ? imp.asSong(p) : imp.asLoop(p); } catch (e) { status(e.message, "error"); }
      } } }, "Import"),
      h("button", { on: { click: () => drop(p) } }, "✕"));
  }

  function metaForm() {
    const p = store.project;
    if (!p) return h("div.empty", "No project open.");
    const m = p.meta;
    const set = (k) => (ev) => store.change((pr) => { pr.meta[k] = ev.target.value; }, { key: "meta." + k, label: "metadata" });
    const text = (k, attrs = {}) => h("input", { type: "text", value: m[k] || "", on: { change: set(k) }, ...attrs });
    const warns = [];
    if (m.license === "CC-BY-4.0" && !m.credit) warns.push("CC-BY-4.0 requires a credit line (author, title, link).");
    if (!m.license || m.license === "unknown") warns.push("License unknown: don't ship or share this track until you know you may.");
    if (!TRACK_ID_RE.test(m.id || "")) warns.push("Track id must match ^[a-z0-9_]+$ to save.");
    return h("div",
      field("id", text("id", { id: "meta-id", pattern: "[a-z0-9_]+" }), "folder name under tracks/"),
      field("title", text("title")),
      field("artist", text("artist")),
      field("license", select(LICENSES, m.license || "unknown", (v) => store.change((pr) => { pr.meta.license = v; }, { label: "license" }), { id: "meta-license" })),
      field("credit", text("credit", { placeholder: "\"Title\" by Author, CC BY 4.0, link" })),
      field("source URL", text("source_url", { type: "url", placeholder: "https://…" })),
      warns.map((w) => h("div.warnbox", w)));
  }

  function shelf() {
    const p = store.project;
    if (!p) return null;
    const list = p.loop_shelf || [];
    const sec = store.section;
    return h("div.list#shelf", list.length ? list.map((l, i) => h("div.item",
      h("div.name", h("div", l.file.replace(/^loops\//, "")), h("div.sub", [l.bars && l.bars + " bars", l.bpm && Math.round(l.bpm) + " bpm", store.doc.loops.has(l.file) ? "" : "MISSING FILE"].filter(Boolean).join(" · "))),
      select(LOOP_ROLES, l.role, (v) => store.change((pr) => { pr.loop_shelf[i].role = v; }, { label: "loop role" })),
      h("button", { title: `Stack into section ${sec + 1}`, on: { click: () => hooks.stackLoop && hooks.stackLoop(l, sec) } }, `+ §${sec + 1}`),
      h("button.danger", { title: "Remove from shelf (sections using it keep it)", on: { click: () => store.change((pr) => { pr.loop_shelf.splice(i, 1); }, { label: "remove loop", structural: true }) } }, "✕"),
    )) : h("div.empty", "No loops yet: import a .mid as Loop."));
  }

  let fileInput;
  function render() {
    fileInput = h("input", { type: "file", accept: ".mid,.midi,audio/midi,audio/*", multiple: true, hidden: true, id: "import-file", on: { change: () => { imp.addFiles(fileInput.files); fileInput.value = ""; } } });
    const zone = h("div.drop#drop", "Drop MIDI or audio files here, or ", h("button", { on: { click: () => fileInput.click() } }, "choose…"), fileInput);
    clear(el,
      h("h3", "Import music"),
      zone,
      pending.length ? h("div.list#pending", pending.map(pendingRow)) : null,
      h("div.muted", { style: { fontSize: "11px" } }, "Recording (WAV, MP3, OGG, …): a new project that plays over it, with hits placed on its kicks, snares and hats. Whole song: a new project; drums become the gesture source, sparse stretches become rest. Loop: goes on this project's shelf, then stack it into sections (Arrange)."),
      h("h3", "Loop shelf"),
      shelf(),
      h("h3", "Metadata & license"),
      metaForm());
  }

  // Drag-and-drop anywhere on the page.
  let depth = 0;
  window.addEventListener("dragenter", (e) => { if (e.dataTransfer?.types?.includes("Files")) { depth++; document.body.classList.add("dropping"); } });
  window.addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; document.body.classList.remove("dropping"); } });
  window.addEventListener("dragover", (e) => { if (e.dataTransfer?.types?.includes("Files")) e.preventDefault(); });
  window.addEventListener("drop", (e) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    depth = 0;
    document.body.classList.remove("dropping");
    imp.addFiles(e.dataTransfer.files);
  });

  const live = liveRender(el, render);
  store.on("project", (r) => live(r.structural));
  store.on("open", render);
  store.on("section", render);
  render();
  return imp;
}

function idFor(p, id) {
  const out = id || slug(p.name);
  if (!TRACK_ID_RE.test(out)) throw new Error("bad id " + out);
  return out;
}

function safe(fn) { try { return fn(); } catch { return null; } }

function sameBytes(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

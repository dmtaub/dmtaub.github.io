// Preview audio, off the main thread. Uses core synth.js so what you hear is
// what the CLI renders.
//
// in:  {type:"backing", id, key, project, loops:{file: Uint8Array}, sampleRate, channels,
//       recording: Float32Array[]|null}   (decoded song.audio at sampleRate)
//      {type:"analyze", id, channels:[Float32Array], sampleRate, opts} (core importAudio)
//      {type:"gestures", id, gestures:[ev], sampleRate, channels}
// out: {type:"backing", id, key, channels:[Float32Array], sampleRate, ms}
//      {type:"gestures", id, channels:[Float32Array], sampleRate, ms}
//      {type:"analyze", id, project, midi: Uint8Array, analysis, ms}
//      {type:"error", id, message}

import { loadCore, tempoOf } from "./core.js";

let arrangement = null;
let length = 0;

self.onmessage = async (ev) => {
  const m = ev.data;
  const core = await loadCore();
  const t0 = performance.now();
  try {
    if (m.type === "analyze") {
      const r = core.importAudio(m.channels, m.sampleRate, m.opts);
      self.postMessage({ type: "analyze", id: m.id, project: r.project, midi: core.writeMidi(r.midi), analysis: r.analysis, ms: performance.now() - t0 });
    } else if (m.type === "backing") {
      const loops = new Map();
      for (const [f, bytes] of Object.entries(m.loops || {})) {
        try { loops.set(f, core.parseMidi(bytes)); } catch (e) { /* bad loop: arrange reports it */ }
      }
      // Metadata never changes the audio; placeholders keep a CC-BY draft without credit renderable.
      const project = { ...m.project, meta: { ...m.project.meta, id: "preview", credit: m.project.meta?.credit || "-" } };
      arrangement = core.buildTrack(project, loops).arrangement;
      const synth = !m.recording || arrangement.backingTracks.length ? core.renderBacking(arrangement, { sampleRate: m.sampleRate, channels: m.channels }) : null;
      const ch = m.recording ? core.mixRecording(m.recording, synth) : synth;
      length = ch[0]?.length || 0;
      self.postMessage({ type: "backing", id: m.id, key: m.key, channels: ch, sampleRate: m.sampleRate, ms: performance.now() - t0, fake: core.isFake }, ch.map((c) => c.buffer));
    } else if (m.type === "gestures") {
      if (!arrangement) throw new Error("render backing first");
      const tempo = tempoOf(arrangement);
      let ch = core.renderGestures(m.gestures, tempo, { sampleRate: m.sampleRate, channels: m.channels, length, arrangement });
      if (!Array.isArray(ch)) ch = [ch];
      self.postMessage({ type: "gestures", id: m.id, channels: ch, sampleRate: m.sampleRate, ms: performance.now() - t0 }, ch.map((c) => c.buffer));
    }
  } catch (e) {
    self.postMessage({ type: "error", id: m.id, message: (e && e.message) || String(e) });
  }
};

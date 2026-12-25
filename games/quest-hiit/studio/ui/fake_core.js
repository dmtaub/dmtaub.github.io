// Stand-in for studio/core/ while it is missing (or broken): just enough of the
// STUDIO.md API that the UI runs. Not deterministic-compatible with the real
// generator; the UI shows a banner whenever these are in use.

const DIFFS = ["easy", "normal", "hard"];

// ------------------------------------------------------------------ midi
function vlq(d, p) {
  let v = 0, b;
  do { b = d[p.i++]; v = (v << 7) | (b & 0x7f); } while (b & 0x80);
  return v;
}

export function parseMidi(bytes) {
  const d = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const str = (o) => String.fromCharCode(d[o], d[o + 1], d[o + 2], d[o + 3]);
  if (str(0) !== "MThd") throw new Error("not a MIDI file");
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const format = dv.getUint16(8), ntr = dv.getUint16(10), ppq = dv.getUint16(12);
  let o = 8 + dv.getUint32(4);
  const tracks = [];
  for (let t = 0; t < ntr && o < d.length; t++) {
    const len = dv.getUint32(o + 4);
    const p = { i: o + 8 };
    const end = p.i + len;
    const events = [];
    const open = new Map();
    let tick = 0, run = 0, name = "";
    while (p.i < end) {
      tick += vlq(d, p);
      let st = d[p.i];
      if (st & 0x80) p.i++; else st = run;
      if (st === 0xff) {
        const type = d[p.i++], l = vlq(d, p);
        const data = d.subarray(p.i, p.i + l);
        p.i += l;
        if (type === 0x51) events.push({ tick, type: "tempo", tempo: (data[0] << 16) | (data[1] << 8) | data[2] });
        else if (type === 0x03) name = new TextDecoder().decode(data);
        else if (type === 0x06 || type === 0x01) events.push({ tick, type: "meta", meta: type, text: new TextDecoder().decode(data) });
        continue;
      }
      if (st === 0xf0 || st === 0xf7) { p.i += vlq(d, p); continue; }
      run = st;
      const hi = st & 0xf0, ch = st & 0x0f;
      const a = d[p.i++], b = hi === 0xc0 || hi === 0xd0 ? 0 : d[p.i++];
      if (hi === 0x90 && b > 0) {
        const ev = { tick, type: "note", channel: ch, note: a, vel: b, dur: 0 };
        events.push(ev);
        open.set(ch * 128 + a, ev);
      } else if (hi === 0x80 || hi === 0x90) {
        const ev = open.get(ch * 128 + a);
        if (ev) { ev.dur = tick - ev.tick; open.delete(ch * 128 + a); }
      }
    }
    tracks.push({ name, events });
    o = end;
  }
  return { format, ppq, tracks };
}

export function writeMidi(obj) {
  // Header + one empty track: enough to look like a chart to the server.
  const ppq = obj.ppq || 480;
  return new Uint8Array([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, 1, ppq >> 8, ppq & 0xff,
    0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 4, 0, 0xff, 0x2f, 0]);
}

export class TempoMap {
  constructor(ppq, changes) {
    this.ppq = ppq;
    this.changes = (changes && changes.length ? changes : [{ tick: 0, tempo: 500000 }]).slice().sort((a, b) => a.tick - b.tick);
    let sec = 0;
    for (let i = 0; i < this.changes.length; i++) {
      const c = this.changes[i];
      if (i > 0) { const p = this.changes[i - 1]; sec += ((c.tick - p.tick) / ppq) * (p.tempo / 1e6); }
      c.sec = sec;
    }
  }
  _at(tick) { let c = this.changes[0]; for (const x of this.changes) { if (x.tick <= tick) c = x; else break; } return c; }
  tickToSec(t) { const c = this._at(t); return c.sec + ((t - c.tick) / this.ppq) * (c.tempo / 1e6); }
  secToTick(s) {
    let c = this.changes[0];
    for (const x of this.changes) { if (x.sec <= s) c = x; else break; }
    return c.tick + ((s - c.sec) * 1e6 / c.tempo) * this.ppq;
  }
  bpmAt(t) { return 60e6 / this._at(t).tempo; }
}

// -------------------------------------------------------------- project
const SECTION_DEFAULTS = {
  density: 0.6,
  mix: { straight: 1, hook: 0.6, uppercut: 0.4, block: 0.4, step: 0.3, duck: 0.15 },
  alternation: 0.8,
  accent: "downbeat",
  rest_behavior: "steps",
  subdivision: 2,
};

export const defaults = {
  section: SECTION_DEFAULTS,
  workout: {
    difficulty: {
      easy: { density_scale: 0.45, same_hand_min_sec: 0.6, any_event_min_sec: 0.4, allow: ["straight", "hook", "block", "step"] },
      normal: { density_scale: 0.75, same_hand_min_sec: 0.4, any_event_min_sec: 0.25, allow: ["straight", "hook", "uppercut", "block", "step", "duck"] },
      hard: { density_scale: 1, same_hand_min_sec: 0.25, any_event_min_sec: 0.15, allow: ["straight", "hook", "uppercut", "block", "step", "duck"] },
    },
    lead_in_bars: 2,
    curve: "flat",
    defaults: SECTION_DEFAULTS,
  },
};

export function newProject(over = {}) {
  return {
    version: 1,
    meta: { id: "untitled", title: "Untitled", artist: "", license: "own", credit: "", source_url: "" },
    seed: 1,
    ppq: 480,
    key: "A minor",
    sections: [
      { kind: "warmup", bars: 8, bpm: [110, 120], intensity: 0.3, backing: { generated: ["bass", "pad", "drums"], loops: [] }, gesture_source: "generated" },
      { kind: "work", bars: 16, bpm: 120, intensity: 0.7, backing: { generated: ["bass", "pad", "lead", "drums"], loops: [] }, gesture_source: "generated" },
      { kind: "rest", bars: 8, bpm: 104, intensity: 0.15, backing: { generated: ["pad"], loops: [] }, gesture_source: "generated" },
      { kind: "cooldown", bars: 8, bpm: [120, 100], intensity: 0.25, backing: { generated: ["bass", "pad"], loops: [] }, gesture_source: "generated" },
    ],
    params: structuredClone(defaults.workout),
    edits: { easy: [], normal: [], hard: [] },
    ...over,
  };
}

export function validate(p) {
  const out = [];
  if (!/^[a-z0-9_]+$/.test(p?.meta?.id || "")) out.push("meta.id must match ^[a-z0-9_]+$");
  if (!p.sections?.length) out.push("no sections");
  return out;
}

// ---------------------------------------------------------------- build
function rng(seed) {
  let s = (seed >>> 0) || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

export function arrange(project) {
  const ppq = project.ppq || 480;
  const bar = ppq * 4;
  const tempo = [];
  const sectionsTicks = [];
  let tick = 0;
  for (const s of project.sections) {
    const [a, b] = Array.isArray(s.bpm) ? s.bpm : [s.bpm, s.bpm];
    for (let i = 0; i < s.bars; i++) {
      const bpm = a + (b - a) * (s.bars > 1 ? i / (s.bars - 1) : 0);
      tempo.push({ tick: tick + i * bar, tempo: Math.round(60e6 / bpm) });
    }
    sectionsTicks.push({ start: tick, end: tick + s.bars * bar, kind: s.kind, intensity: s.intensity });
    tick += s.bars * bar;
  }
  return { tempo: new TempoMap(ppq, tempo), sectionsTicks, backingTracks: [], onsetsBySection: [], ppq, endTick: tick };
}

const GROUP_GESTURES = { straight: [0, 1], hook: [2, 3], uppercut: [4, 5], block: [6, 7, 8, 9], step: [10, 11, 12], duck: [13] };
const SOUND = [36, 36, 38, 38, 45, 45, 49, 49, 49, 49, 42, 42, 42, 51];

export function generateGestures(project, arr) {
  const out = {};
  const wp = project.params || defaults.workout;
  for (const d of DIFFS) {
    const r = rng(project.seed + DIFFS.indexOf(d) * 7919);
    const dp = wp.difficulty?.[d] || defaults.workout.difficulty[d];
    const evs = [];
    let hand = 0;
    project.sections.forEach((s, i) => {
      const sp = { ...SECTION_DEFAULTS, ...(wp.defaults || {}), ...(s.params || {}) };
      const span = arr.sectionsTicks[i];
      const step = arr.ppq / (sp.subdivision || 1);
      const allow = (dp.allow || []).filter((g) => (sp.mix?.[g] ?? 0) > 0);
      if (!allow.length) return;
      for (let t = span.start; t < span.end; t += step) {
        if (r() > sp.density * s.intensity * dp.density_scale * 1.4) continue;
        let tot = 0;
        for (const g of allow) tot += sp.mix[g];
        let x = r() * tot, grp = allow[0];
        for (const g of allow) { x -= sp.mix[g]; if (x <= 0) { grp = g; break; } }
        const opts = GROUP_GESTURES[grp];
        let g = opts.length === 2 ? opts[hand] : opts[Math.floor(r() * opts.length)];
        if (opts.length === 2) hand = r() < sp.alternation ? 1 - hand : hand;
        evs.push({ tick: Math.round(t), dur: g >= 6 && g <= 9 || g === 13 ? arr.ppq : 0, gesture: g, sound: SOUND[g], vel: (t - span.start) % (arr.ppq * 4) === 0 ? 110 : 90, locked: false });
      }
    });
    out[d] = applyEdits(evs, project.edits?.[d] || []);
  }
  return out;
}

function applyEdits(evs, edits) {
  const find = (e) => evs.findIndex((x) => x.tick === e.tick && x.gesture === e.gesture);
  for (const e of edits) {
    const i = find(e);
    if (e.op === "add") {
      const g = e.gesture;
      evs.push({ tick: e.tick, dur: e.dur ?? 0, gesture: g, sound: e.sound ?? SOUND[g], vel: e.accent ? 110 : 90, locked: true });
    } else if (i < 0) continue;
    else if (e.op === "remove") evs.splice(i, 1);
    else if (e.op === "move") Object.assign(evs[i], { tick: e.to_tick, gesture: e.to_gesture ?? evs[i].gesture, locked: true });
    else if (e.op === "change") {
      const ev = evs[i];
      if (e.to_gesture !== undefined) ev.gesture = e.to_gesture;
      if (e.accent !== undefined) ev.vel = e.accent ? 110 : 90;
      if (e.sound !== undefined) ev.sound = e.sound;
      if (e.dur !== undefined) ev.dur = e.dur;
      ev.locked = true;
    }
  }
  return evs.sort((a, b) => a.tick - b.tick || a.gesture - b.gesture);
}

export function buildTrack(project, loopFiles) {
  const arrangement = arrange(project, loopFiles);
  const gestures = generateGestures(project, arrangement);
  const stats = {};
  for (const d of DIFFS) stats[d] = { events: gestures[d].length };
  return { chartMid: writeMidi({ ppq: arrangement.ppq }), trackJson: trackJson(project, stats), stats, arrangement, gestures };
}

export function trackJson(project, stats) {
  const m = project.meta || {};
  return { id: m.id, title: m.title, artist: m.artist, source: "generated", preview_start_sec: 0, difficulties: DIFFS, license: m.license, credit: m.credit, source_url: m.source_url, stats };
}

export function readChart() { throw new Error("readChart: core missing"); }

// --------------------------------------------------------------- import
export function importLoop(midi) {
  const notes = midi.tracks.flatMap((t) => t.events.filter((e) => e.type === "note"));
  const last = notes.reduce((m, e) => Math.max(m, e.tick + (e.dur || 0)), 0);
  const drums = notes.some((e) => e.channel === 9);
  const tempo = midi.tracks.flatMap((t) => t.events).find((e) => e.type === "tempo");
  const avg = notes.length ? notes.reduce((s, e) => s + e.note, 0) / notes.length : 60;
  return { role: drums ? "drums" : avg < 52 ? "bass" : "lead", bars: Math.max(1, Math.ceil(last / (midi.ppq * 4))), bpm: tempo ? Math.round(60e6 / tempo.tempo) : 120 };
}

export function importSong(midi, opts = {}) {
  const info = importLoop(midi);
  const p = newProject();
  p.meta.id = opts.id || "imported";
  p.meta.title = opts.title || p.meta.id;
  p.sections = [{ kind: "work", bars: info.bars, bpm: info.bpm, intensity: 0.7,
    backing: { generated: [], loops: [{ file: opts.file || "loops/song.mid", track: 0, role: "other", transpose: 0, gain: 1 }] },
    gesture_source: "song" }];
  return p;
}

// ---------------------------------------------------------------- audio
export function renderBacking(arr, { sampleRate = 44100, channels = 2 } = {}) {
  const secs = arr.tempo.tickToSec(arr.endTick) + 1;
  const n = Math.ceil(secs * sampleRate);
  const ch = Array.from({ length: channels }, () => new Float32Array(n));
  for (let t = 0; t < arr.endTick; t += arr.ppq) {
    const s0 = Math.floor(arr.tempo.tickToSec(t) * sampleRate);
    const f = (t / arr.ppq) % 4 === 0 ? 55 : 82.5;
    for (let i = 0; i < sampleRate * 0.25 && s0 + i < n; i++) {
      const v = Math.sin(2 * Math.PI * f * i / sampleRate) * 0.25 * Math.exp(-i / (sampleRate * 0.08));
      for (const c of ch) c[s0 + i] += v;
    }
  }
  return ch;
}

export function renderGestures(evs, tempo, { sampleRate = 44100, channels = 2, length } = {}) {
  const last = evs.length ? tempo.tickToSec(evs[evs.length - 1].tick) + 1 : 1;
  const n = length || Math.ceil(last * sampleRate);
  const ch = Array.from({ length: channels }, () => new Float32Array(n));
  let seed = 7;
  for (const e of evs) {
    const s0 = Math.floor(tempo.tickToSec(e.tick) * sampleRate);
    for (let i = 0; i < sampleRate * 0.05 && s0 + i < n; i++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      const v = ((seed / 2 ** 32) * 2 - 1) * 0.3 * Math.exp(-i / (sampleRate * 0.01));
      for (const c of ch) c[s0 + i] += v;
    }
  }
  return ch;
}

export function encodeWav(channels, sr) {
  const n = channels[0].length, nc = channels.length;
  const buf = new ArrayBuffer(44 + n * nc * 2);
  const dv = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); dv.setUint32(4, 36 + n * nc * 2, true); w(8, "WAVE"); w(12, "fmt ");
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, nc, true);
  dv.setUint32(24, sr, true); dv.setUint32(28, sr * nc * 2, true); dv.setUint16(32, nc * 2, true);
  dv.setUint16(34, 16, true); w(36, "data"); dv.setUint32(40, n * nc * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++) {
    dv.setInt16(o, Math.max(-1, Math.min(1, channels[c][i])) * 32767, true);
    o += 2;
  }
  return new Uint8Array(buf);
}

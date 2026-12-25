// Preview: renders backing + gesture stems in a worker (core synth.js), plays
// them with WebAudio, drives the timeline playhead. The backing re-renders only
// when the arrangement changes (backingKey); edits and tuning re-render only
// the gesture stem.

import { tempoOf, sectionsOf, endTickOf, ppqOf } from "./core.js";
import { debounce } from "./dom.js";
import { decodeAudio } from "./recording.js";

export function backingKey(p, sampleRate, channels) {
  return JSON.stringify({
    sr: sampleRate, ch: channels, seed: p.seed, key: p.key, style: p.style || null, ppq: p.ppq, song: p.song || null,
    lead: p.params?.lead_in_bars ?? null, bpb: p.beats_per_bar || 4,
    sections: p.sections.map((s) => ({ kind: s.kind, bars: s.bars, bpm: s.bpm, intensity: s.intensity, backing: s.backing })),
  });
}

export function createPreview(store, timeline, hooks = {}) {
  const worker = new Worker(new URL("./render_worker.js", import.meta.url), { type: "module" });
  const p = {
    sampleRate: 22050,
    channels: 1,
    backing: null,      // Float32Array[]
    gestures: null,
    gesturesFor: null,  // JSON of the events rendered
    key: null,          // backingKey rendered
    rendering: false,
    ctx: null,
    playing: false,
    startCtx: 0,        // ctx.currentTime at start
    startSec: 0,        // song time at start
    loop: null,         // {start, end} seconds
    metronome: false,
    stems: { backing: { mute: false, solo: false }, gestures: { mute: false, solo: false } },
    lastMs: { backing: 0, gestures: 0 },
    error: null,
  };
  let reqId = 0;
  const waiting = new Map();
  let nodes = [];
  let gains = {};
  let raf = 0;
  let metroTimer = 0;
  let metroNext = 0;

  worker.onmessage = (ev) => {
    const m = ev.data;
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (w) (m.type === "error" ? w.reject(new Error(m.message)) : w.resolve(m));
  };
  worker.onerror = (e) => { p.error = e.message || "worker failed"; hooks.onState && hooks.onState(); };
  const call = (msg, transfer) => new Promise((resolve, reject) => {
    const id = ++reqId;
    waiting.set(id, { resolve, reject });
    worker.postMessage({ ...msg, id }, transfer || []);
  });

  // Bring the stems up to date with the current build. Resolves when done.
  let chain = Promise.resolve();
  p.render = () => {
    chain = chain.then(doRender, doRender);
    return chain;
  };
  async function doRender() {
    const s = store;
    if (!s.doc || !s.build) return;
    const key = backingKey(s.project, p.sampleRate, p.channels);
    const evs = s.build.gestures?.[s.diff] || [];
    const evKey = s.diff + JSON.stringify(evs.map((e) => [e.tick, e.gesture, e.sound, e.vel, e.dur]));
    if (key === p.key && evKey === p.gesturesFor) return;
    p.rendering = true;
    p.error = null;
    hooks.onState && hooks.onState();
    try {
      const wasPlaying = p.playing;
      const at = p.position();
      let changed = false;
      if (key !== p.key) {
        const loops = {};
        for (const [f, b] of s.doc.loops) if (f.endsWith(".mid")) loops[f] = b;
        const audio = s.core.audioFile(s.project);
        const bytes = audio && s.doc.loops.get(audio);
        if (audio && !bytes) throw new Error(`${audio} is not in this project (recordings are not committed); import the song again`);
        const recording = bytes ? await decodeAudio(bytes, p.sampleRate, p.channels) : null;
        const r = await call({ type: "backing", key, project: s.project, loops, recording, sampleRate: p.sampleRate, channels: p.channels }, recording ? recording.map((c) => c.buffer) : []);
        p.backing = r.channels;
        p.key = key;
        p.lastMs.backing = r.ms;
        p.gesturesFor = null;
        changed = true;
      }
      if (evKey !== p.gesturesFor) {
        const r = await call({ type: "gestures", gestures: evs, sampleRate: p.sampleRate, channels: p.channels });
        p.gestures = r.channels;
        p.gesturesFor = evKey;
        p.lastMs.gestures = r.ms;
        changed = true;
      }
      if (changed && wasPlaying) { stopNodes(); start(at); }
    } catch (e) {
      p.error = e.message;
    } finally {
      p.rendering = false;
      hooks.onState && hooks.onState();
    }
  }
  const renderSoon = debounce(() => p.render(), 500);
  store.on("build", () => renderSoon());
  store.on("diff", () => renderSoon());
  store.on("open", () => { p.stop(); p.key = null; p.gesturesFor = null; p.backing = null; p.gestures = null; });

  p.duration = () => (p.backing ? p.backing[0].length / p.sampleRate : 0);

  function audio() {
    if (!p.ctx) p.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (p.ctx.state === "suspended") p.ctx.resume();
    return p.ctx;
  }

  function bufferOf(chs) {
    const ctx = audio();
    const len = Math.max(1, ...chs.map((c) => c.length));
    const b = ctx.createBuffer(chs.length, len, p.sampleRate);
    chs.forEach((c, i) => b.copyToChannel(c, i));
    return b;
  }

  function stemGain(name) {
    const st = p.stems;
    const anySolo = st.backing.solo || st.gestures.solo;
    if (st[name].mute) return 0;
    if (anySolo && !st[name].solo) return 0;
    return 1;
  }
  p.applyGains = () => {
    for (const [k, g] of Object.entries(gains)) if (g) g.gain.value = stemGain(k);
    hooks.onState && hooks.onState();
  };

  function start(fromSec) {
    const ctx = audio();
    const dur = p.duration();
    if (!dur) return;
    if (p.loop && (fromSec < p.loop.start || fromSec >= p.loop.end)) fromSec = p.loop.start;
    fromSec = Math.max(0, Math.min(fromSec, dur - 0.01));
    const when = ctx.currentTime + 0.05;
    for (const name of ["backing", "gestures"]) {
      const chs = p[name];
      if (!chs) continue;
      const src = ctx.createBufferSource();
      src.buffer = bufferOf(chs);
      if (p.loop) { src.loop = true; src.loopStart = p.loop.start; src.loopEnd = p.loop.end; }
      const g = ctx.createGain();
      g.gain.value = stemGain(name);
      src.connect(g).connect(ctx.destination);
      src.start(when, fromSec);
      nodes.push(src);
      gains[name] = g;
    }
    p.startCtx = when;
    p.startSec = fromSec;
    p.playing = true;
    metroNext = 0;
    clearInterval(metroTimer);
    metroTimer = setInterval(scheduleMetronome, 50);
    tick();
    hooks.onState && hooks.onState();
  }

  function stopNodes() {
    for (const n of nodes) { try { n.stop(); } catch {} }
    nodes = [];
    gains = {};
    clearInterval(metroTimer);
    cancelAnimationFrame(raf);
  }

  // Song time now (seconds), accounting for the loop.
  p.position = () => {
    if (!p.playing) return p.startSec;
    let t = p.startSec + Math.max(0, p.ctx.currentTime - p.startCtx);
    if (p.loop && t >= p.loop.end) t = p.loop.start + ((t - p.loop.start) % (p.loop.end - p.loop.start));
    return t;
  };

  function tick() {
    const t = p.position();
    timeline.setPlayhead(t);
    hooks.onTime && hooks.onTime(t);
    if (!p.loop && t >= p.duration()) { p.pause(); p.startSec = 0; return; }
    raf = requestAnimationFrame(tick);
  }

  // Look-ahead click scheduler (beats from the tempo map; accent on bars).
  function scheduleMetronome() {
    if (!p.metronome || !p.playing || !store.build) return;
    const ctx = p.ctx;
    const tempo = tempoOf(store.build.arrangement);
    const ppq = ppqOf(store.build.arrangement, store.project);
    const bpb = store.project.beats_per_bar || 4;
    const now = p.position();
    const ahead = 0.2;
    let beat = Math.max(metroNext, Math.ceil(tempo.secToTick(now) / ppq - 1e-6));
    for (;;) {
      const sec = tempo.tickToSec(beat * ppq);
      if (sec > now + ahead) break;
      if (sec >= now - 0.01) {
        const at = ctx.currentTime + (sec - now);
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.frequency.value = beat % bpb === 0 ? 1760 : 1100;
        g.gain.setValueAtTime(0.25, at);
        g.gain.exponentialRampToValueAtTime(0.001, at + 0.05);
        o.connect(g).connect(ctx.destination);
        o.start(at);
        o.stop(at + 0.06);
      }
      beat++;
    }
    metroNext = beat;
    if (p.loop && now + ahead >= p.loop.end) metroNext = 0;
  }

  p.play = async (from) => {
    audio();
    await p.render();
    stopNodes();
    start(from ?? p.startSec);
  };
  p.pause = () => {
    if (!p.playing) return;
    p.startSec = p.position();
    p.playing = false;
    stopNodes();
    hooks.onState && hooks.onState();
  };
  p.stop = () => { p.pause(); p.startSec = 0; timeline.setPlayhead(null); hooks.onState && hooks.onState(); };
  p.toggle = () => (p.playing ? p.pause() : p.play());
  p.seek = (sec) => {
    if (p.playing) { stopNodes(); start(sec); } else { p.startSec = sec; timeline.setPlayhead(sec); }
  };
  p.setLoopTicks = (l) => {
    const tempo = tempoOf(store.build?.arrangement);
    p.loop = l ? { start: tempo.tickToSec(l.start), end: tempo.tickToSec(l.end) } : null;
    if (p.playing) { const at = p.position(); stopNodes(); start(at); }
    hooks.onState && hooks.onState();
  };
  p.setQuality = (sr, ch) => { p.sampleRate = sr; p.channels = ch; p.key = null; p.gesturesFor = null; renderSoon(); };

  // Decoded recording -> {project, midi, analysis}, off the main thread.
  p.analyze = (channels, sampleRate, opts) => call({ type: "analyze", channels, sampleRate, opts });

  // Backing as WAV (for the game and saving). Renders first if needed.
  p.backingWav = async () => {
    await p.render();
    if (!p.backing) return null;
    return store.core.encodeWav(p.backing, p.sampleRate);
  };

  p.sectionAt = (sec) => {
    if (!store.build) return -1;
    const tick = tempoOf(store.build.arrangement).secToTick(sec);
    return sectionsOf(store.build.arrangement, store.project).findIndex((s) => tick >= s.start && tick < s.end);
  };
  p.endSec = () => (store.build ? tempoOf(store.build.arrangement).tickToSec(endTickOf(store.build.arrangement, store.project)) : 0);
  return p;
}

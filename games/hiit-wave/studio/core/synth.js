// Tiny deterministic synth, pure JS (Float32Array, no WebAudio): band-limited
// wavetable oscillators, linear ADSR, synthesized GM drum one-shots. Browser
// and CLI render identically.
//
//   const [L, R] = renderBacking(arrangement)            // every non-"G:" track
//   const [L, R] = renderGestures(gestures.hard, arrangement.tempo, {endTick})
//   const hit = drumOneShot(38, 44100)
import { CRASHES, isGestureTrack } from './gestures.js';
import { DRUM_CHANNEL } from './midi.js';
import { rng } from './rng.js';

export const SAMPLE_RATE = 44100;
export const TAIL_SEC = 2;
const TABLE = 2048;

// ---------------- oscillators ----------------

const tables = new Map();
function wavetable(shape, harmonics) {
  const key = `${shape}:${harmonics}`;
  let t = tables.get(key);
  if (t) return t;
  t = new Float32Array(TABLE);
  for (let i = 0; i < TABLE; i++) {
    const ph = (i / TABLE) * 2 * Math.PI;
    let v = 0;
    if (shape === 'sine') v = Math.sin(ph);
    else {
      for (let k = 1; k <= Math.max(1, harmonics); k++) {
        if (shape === 'saw') v += Math.sin(k * ph) / k;
        else if (shape === 'square' && k % 2 === 1) v += Math.sin(k * ph) / k;
        else if (shape === 'triangle' && k % 2 === 1) v += ((((k - 1) / 2) % 2) ? -1 : 1) * Math.sin(k * ph) / (k * k);
      }
    }
    t[i] = v;
  }
  let peak = 0;
  for (const v of t) peak = Math.max(peak, Math.abs(v));
  if (peak) for (let i = 0; i < TABLE; i++) t[i] /= peak;
  tables.set(key, t);
  return t;
}

function tableFor(shape, freq, cutoff) {
  let h = Math.floor(Math.max(1, Math.min(64, Math.floor(cutoff / Math.max(freq, 1)))));
  h = shape === 'sine' ? 1 : h <= 8 ? h : Math.floor(h / 4) * 4;
  return wavetable(shape, h);
}

export const midiHz = (note) => 440 * 2 ** ((note - 69) / 12);

// name: [voices [shape, detune cents, gain], cutoff Hz, [a, d, s, r], gain]
export const INSTRUMENTS = {
  bass: [[['saw', 0, 0.7], ['sine', -1200, 0.6]], 1400, [0.004, 0.12, 0.6, 0.06], 0.55],
  pad: [[['saw', -7, 0.5], ['saw', 7, 0.5], ['triangle', 0, 0.4]], 2600, [0.25, 0.4, 0.75, 0.6], 0.16],
  lead: [[['square', 0, 0.6], ['saw', 5, 0.3]], 4200, [0.005, 0.09, 0.35, 0.08], 0.16],
  pluck: [[['saw', 0, 0.6], ['square', 6, 0.4]], 3200, [0.002, 0.16, 0, 0.04], 0.24],
  organ: [[['sine', 0, 0.6], ['sine', 1200, 0.35], ['sine', 1902, 0.25]], 4000, [0.004, 0.08, 0.7, 0.06], 0.17],
  bell: [[['sine', 0, 0.7], ['sine', 2400, 0.25]], 6000, [0.002, 0.4, 0.05, 0.3], 0.2],
  supersaw: [[['saw', -13, 0.35], ['saw', -4, 0.35], ['saw', 5, 0.35], ['saw', 12, 0.35]], 5200, [0.008, 0.2, 0.7, 0.12], 0.12],
  growl: [[['saw', -10, 0.45], ['saw', 10, 0.45], ['sine', -1200, 0.6]], 900, [0.006, 0.2, 0.75, 0.08], 0.5],
  keys: [[['triangle', 0, 0.8], ['saw', 0, 0.2]], 3000, [0.003, 0.3, 0.3, 0.2], 0.22],
};

export function instrumentForProgram(program) {
  if (program === 39) return 'growl';
  if (program === 90) return 'supersaw';
  if (program === 28) return 'pluck';
  if (program >= 8 && program <= 15) return 'bell';
  if (program >= 16 && program <= 23) return 'organ';
  if (program >= 32 && program <= 39) return 'bass';
  if (program >= 80 && program <= 87) return 'lead';
  if ((program >= 88 && program <= 95) || (program >= 48 && program <= 55)) return 'pad';
  return 'keys';
}

/** Add one note into out channels at sample i0 with per-channel gains. */
function mixNote(out, gains, i0, inst, note, vel, durSec, sr) {
  const [voices, cutoff, [a, d, s, r], gain] = INSTRUMENTS[inst];
  const nHold = Math.max(1, Math.floor(durSec * sr));
  const A = Math.max(1, Math.floor(a * sr)), D = Math.max(1, Math.floor(d * sr)), R = Math.floor(r * sr);
  const n = nHold + R;
  const envAt = (i) => (i < A ? i / A : i < A + D ? 1 + (s - 1) * (i - A) / D : s);
  const relLevel = envAt(Math.min(nHold, n - 1));
  const f0 = midiHz(note);
  const vs = voices.map(([shape, cents, g]) => {
    const f = f0 * 2 ** (cents / 1200);
    return { tab: tableFor(shape, f, cutoff), inc: f / sr, g };
  });
  const amp = gain * (vel / 127) ** 1.3;
  const len = out[0].length;
  const end = Math.min(n, len - i0);
  const relDen = Math.max(1, n - nHold - 1);
  for (let i = 0; i < end; i++) {
    const env = i < nHold ? envAt(i) : relLevel * (1 - (i - nHold) / relDen);
    let v = 0;
    for (let k = 0; k < vs.length; k++) {
      const ph = i * vs[k].inc;
      v += vs[k].g * vs[k].tab[((ph - Math.floor(ph)) * TABLE) | 0];
    }
    v *= env * amp;
    for (let c = 0; c < out.length; c++) out[c][i0 + i] += v * gains[c];
  }
}

// ---------------- drums ----------------

const TOM_PITCH = { 41: 90, 43: 105, 45: 125, 47: 145, 48: 165, 50: 190 };
const drumCache = new Map();

/** Full-velocity one-shot for a GM drum note (<= 0.6 s, peak 0.9). Cached. */
export function drumOneShot(note, sr = SAMPLE_RATE) {
  const key = `${note}:${sr}`;
  if (drumCache.has(key)) return drumCache.get(key);
  const N = (sec) => Math.floor(sec * sr);
  const noise = (n) => { const r = rng('drum', note); const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = r.random() * 2 - 1; return x; };
  const decay = (tau, n) => { const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = Math.exp(-i / sr / tau); return x; };
  const sweep = (fs, fe, tau, n) => {
    const x = new Float32Array(n); let ph = 0;
    for (let i = 0; i < n; i++) { ph += fe + (fs - fe) * Math.exp(-i / sr / tau); x[i] = Math.sin(2 * Math.PI * ph / sr); }
    return x;
  };
  const hp = (x, order = 1) => {
    for (let o = 0; o < order; o++) { let prev = x[0]; for (let i = 0; i < x.length; i++) { const v = x[i]; x[i] = v - prev; prev = v; } }
    return x;
  };
  const lp = (x, w) => {
    const y = new Float32Array(x.length); const h = Math.floor((w - 1) / 2);
    for (let i = 0; i < x.length; i++) { let s = 0; for (let k = -h; k < w - h; k++) { const j = i + k; if (j >= 0 && j < x.length) s += x[j]; } y[i] = s / w; }
    return y;
  };
  const mul = (a, b, g = 1) => { for (let i = 0; i < a.length; i++) a[i] *= b[i] * g; return a; };
  const add = (a, b) => { for (let i = 0; i < a.length; i++) a[i] += b[i]; return a; };
  const fadeTail = (x, sec) => { const m = N(sec); for (let i = 0; i < m; i++) x[x.length - m + i] *= 1 - i / (m - 1); };
  let x, n;
  if (note === 35 || note === 36) {
    n = N(0.45);
    x = add(mul(sweep(160, 48, 0.035, n), decay(0.16, n)), mul(hp(noise(n)), decay(0.004, n), 0.4));
  } else if (note >= 37 && note <= 40) {
    n = N(0.32);
    x = add(mul(sweep(260, 185, 0.03, n), decay(0.07, n), 0.6), mul(hp(noise(n)), decay(0.11, n), 0.9));
  } else if (note === 42 || note === 44) {
    n = N(0.12); x = mul(hp(noise(n), 2), decay(0.025, n));
  } else if (note === 46) {
    n = N(0.5); x = mul(hp(noise(n), 2), decay(0.16, n));
  } else if (TOM_PITCH[note]) {
    n = N(0.5); const f = TOM_PITCH[note];
    x = add(mul(sweep(f * 1.6, f, 0.05, n), decay(0.18, n)), mul(lp(noise(n), 6), decay(0.02, n), 0.3));
  } else if (CRASHES.has(note)) {
    n = N(0.6);
    const nz = hp(noise(n)); const dc = decay(0.28, n); x = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let m = 0; for (const f of [523, 847, 1243, 1607]) m += Math.sign(Math.sin(2 * Math.PI * f * i / sr));
      x[i] = (nz[i] * 0.8 + m * 0.08) * dc[i];
    }
    fadeTail(x, 0.05);
  } else if ([51, 53, 59].includes(note)) {
    n = N(0.6);
    const nz = hp(noise(n), 2); const dc = decay(0.22, n); x = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let p = 0; for (const f of [3200, 4710, 5980]) p += Math.sin(2 * Math.PI * f * i / sr);
      x[i] = (p * 0.25 + nz[i] * 0.5) * dc[i];
    }
    fadeTail(x, 0.05);
  } else {
    n = N(0.1); x = mul(hp(noise(n)), decay(0.02, n));
  }
  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  const g = 0.9 / (peak || 1);
  for (let i = 0; i < x.length; i++) x[i] *= g;
  drumCache.set(key, x);
  return x;
}

// ---------------- mixing ----------------

const PAN = { 0: 0, 1: -0.25, 2: 0.3, 3: -0.4, 4: 0.4, 5: -0.15, 6: 0.15, 9: 0.1, 13: -0.5, 15: -0.3 };
const DRUM_PAN = { 42: 0.3, 46: 0.3, 51: 0.35, 49: -0.2, 41: -0.3, 45: 0, 48: 0.25 };

function panGains(p, channels) {
  const a = (p + 1) * Math.PI / 4;
  const l = Math.cos(a), r = Math.sin(a);
  return channels === 1 ? [(l + r) / 2] : channels === 2 ? [l, r] : Array.from({ length: channels }, (_, i) => (i % 2 ? r : l));
}

function addDrum(out, i0, note, vel, sr) {
  const buf = drumOneShot(note, sr);
  const g = (vel / 127) ** 1.2 * 0.5;
  const gains = panGains(DRUM_PAN[note] ?? 0, out.length).map((x) => x * g);
  const end = Math.min(buf.length, out[0].length - i0);
  for (let c = 0; c < out.length; c++) { const o = out[c], gc = gains[c]; for (let i = 0; i < end; i++) o[i0 + i] += buf[i] * gc; }
}

function master(out) {
  for (const o of out) for (let i = 0; i < o.length; i++) o[i] = Math.tanh(o[i] * 1.6);
  return out;
}

function alloc(seconds, sr, channels, length) {
  const n = length > 0 ? Math.floor(length) : Math.floor(seconds * sr) + 1;
  return Array.from({ length: channels }, () => new Float32Array(n));
}

/**
 * Render every backing track (names not starting with "G:") of an arrangement
 * or a readChart() result. Returns one Float32Array per channel, length =
 * end of song + tailSec (or `length` samples when given). Channel 9 = GM drums; other
 * channels pick an instrument from their first program change.
 */
export function renderBacking(arrangement, { sampleRate = SAMPLE_RATE, channels = 2, tailSec = TAIL_SEC, endTick, length } = {}) {
  const tempo = arrangement.tempo;
  const tracks = (arrangement.backingTracks || arrangement.backing || []).filter((t) => !isGestureTrack(t));
  const end = endTick ?? arrangement.endTick ?? 0;
  const out = alloc(tempo.tickToSec(end) + tailSec, sampleRate, channels, length);
  const n = out[0].length;
  for (const tr of tracks) {
    const programs = new Map();
    for (const e of [...tr.events].sort((a, b) => a.tick - b.tick)) {
      if (e.type === 'program' && !programs.has(e.channel)) programs.set(e.channel, e.program);
    }
    for (const e of tr.events) {
      if (e.type !== 'note') continue;
      const t0 = tempo.tickToSec(e.tick);
      const i0 = Math.floor(t0 * sampleRate);
      if (i0 >= n) continue;
      if (e.channel === DRUM_CHANNEL) addDrum(out, i0, e.note, e.vel, sampleRate);
      else {
        const inst = instrumentForProgram(programs.get(e.channel) ?? 0);
        mixNote(out, panGains(PAN[e.channel] ?? 0, channels), i0, inst, e.note, e.vel, tempo.tickToSec(e.tick + e.dur) - t0, sampleRate);
      }
    }
  }
  return master(out);
}

/**
 * Render one difficulty's gestures as their drum sounds (Track Preview, the
 * studio's "hear the chart"). `gestures`: [{tick, sound, vel}]. Length runs
 * to `endTick` (default: arrangement.endTick, else the last event) + tailSec,
 * or exactly `length` samples (to line up with a backing render).
 */
export function renderGestures(gestures, tempo, { sampleRate = SAMPLE_RATE, channels = 2, tailSec = TAIL_SEC, endTick, length, arrangement } = {}) {
  const last = Math.max(0, ...gestures.map((e) => e.tick + (e.dur || 0)));
  const out = alloc(tempo.tickToSec(endTick ?? arrangement?.endTick ?? last) + tailSec, sampleRate, channels, length);
  for (const e of gestures) {
    const i0 = Math.floor(tempo.tickToSec(e.tick) * sampleRate);
    if (i0 < out[0].length) addDrum(out, i0, e.sound, e.vel, sampleRate);
  }
  return master(out);
}

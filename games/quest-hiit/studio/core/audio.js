// Bring your own recording: find the drum sounds in decoded audio, and turn
// them into the same kind of MIDI a song import uses, so the rest of the
// studio (sections, generator, rules, edits) needs no audio code. Pure JS.
//
//   const a = analyzeAudio([L, R], 44100)      // {onsets, beats, bpm, ...}
//   const midi = analysisToMidi(a)             // drums on channel 9, tempo map from the beats
//   importAudio([L, R], 44100, {id, audio: "loops/x.wav"}) -> {project, midi, analysis}
//
// Every onset keeps its measured time: the tempo map is only the ruler that
// sections and thinning use, so a wrong beat guess never moves a hit off its sound.
import { DRUM_MODEL } from './drum_model.js';
import { DRUM } from './gestures.js';
import { importSong } from './importer.js';
import { DRUM_CHANNEL, TempoMap, ev, namedTrack } from './midi.js';

const WIN_SEC = 0.0232;           // STFT window (1024 at 44.1 kHz)
const HOP_SEC = 0.0058;
const PPQ = 480;
const BPB = 4;
const MIN_BPM = 70, MAX_BPM = 180;
// Hz: [from, to] per flux band
const BANDS = { low: [30, 150], mid: [400, 2000], himid: [2000, 6000], high: [7000, 16000] };
const BAND_NAMES = Object.keys(BANDS);
/** Peaks of different bands closer than this are one sound. */
const MERGE_SEC = 0.035;
const MIN_GAP_SEC = 0.07;
/** Below this many drum sounds per second, pitched onsets stand in for drums. */
const SPARSE_PER_SEC = 0.5;
export const SOUND_NOTE = Object.freeze({
  kick: DRUM.KICK, snare: DRUM.SNARE, hat: DRUM.HAT_CLOSED, open_hat: DRUM.HAT_OPEN, crash: DRUM.CRASH, tone: DRUM.KICK,
});

// ---------------- spectral flux ----------------

/** In-place radix-2 FFT with precomputed tables. */
function makeFft(n) {
  const bits = Math.log2(n);
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2), rev = new Uint32Array(n);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
  return (re, im) => {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let size = 2; size <= n; size *= 2) {
      const half = size / 2, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let k = 0, w = 0; k < half; k++, w += step) {
          const a = i + k, b = a + half;
          const xr = re[b] * cos[w] + im[b] * sin[w], xi = im[b] * cos[w] - re[b] * sin[w];
          re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        }
      }
    }
  };
}

const quantile = (xs, q) => {
  const s = Float32Array.from(xs).sort();
  return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0;
};
const median = (xs) => quantile(xs, 0.5);

/** Per band: positive log-spectral change and level (dB) per frame. Frame f is centred on f * hop. */
function spectralFlux(x, sr) {
  const n = 2 ** Math.round(Math.log2(WIN_SEC * sr));
  const hop = Math.round(HOP_SEC * sr);
  const frames = Math.max(1, Math.floor(x.length / hop) + 1);
  const fft = makeFft(n);
  const win = Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n));
  const ranges = BAND_NAMES.map((b) => {
    const lo = Math.max(1, Math.round(BANDS[b][0] * n / sr));
    return [lo, Math.max(lo + 1, Math.min(n / 2, Math.round(BANDS[b][1] * n / sr)))];
  });
  const flux = {}, level = {};
  for (const b of BAND_NAMES) { flux[b] = new Float32Array(frames); level[b] = new Float32Array(frames); }
  const re = new Float64Array(n), im = new Float64Array(n);
  // log magnitudes of the last two frames: change is measured over 2 hops
  let prev = new Float32Array(n / 2), prev2 = new Float32Array(n / 2), cur = new Float32Array(n / 2);
  let peak = 0;
  for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
  const gain = 1000 / ((peak || 1) * n / 4);   // quiet detail (-60 dB) sits at the log's knee
  for (let f = 0; f < frames; f++) {
    const at = f * hop - n / 2;
    for (let i = 0; i < n; i++) { const j = at + i; re[i] = j >= 0 && j < x.length ? x[j] * win[i] : 0; im[i] = 0; }
    fft(re, im);
    ranges.forEach(([lo, hi], bi) => {
      let up = 0, pow = 0;
      for (let k = lo; k < hi; k++) {
        const m = Math.hypot(re[k], im[k]) * gain;
        cur[k] = Math.log1p(m);
        pow += m * m;
        up += Math.max(0, cur[k] - prev2[k]);
      }
      flux[BAND_NAMES[bi]][f] = f < 2 ? 0 : up / (hi - lo);
      level[BAND_NAMES[bi]][f] = 10 * Math.log10(pow / (hi - lo) + 1e-3);
    });
    const t = prev2; prev2 = prev; prev = cur; cur = t;
  }
  return { flux, level, frames, hopSec: hop / sr };
}

/** Local maxima well above their surroundings: [{f, v}] (v = height over the local mean). */
function pickPeaks(env, hopSec) {
  const r = Math.round(0.03 / hopSec), w = Math.round(0.25 / hopSec);
  const strong = quantile(env, 0.98);
  const cum = new Float64Array(env.length + 1);
  for (let i = 0; i < env.length; i++) cum[i + 1] = cum[i] + env[i];
  const out = [];
  let last = -1e9;
  for (let f = 1; f < env.length - 1; f++) {
    const v = env[f];
    if (v < 0.22 * strong || v < 0.12) continue;
    let top = true;
    for (let k = Math.max(0, f - r); top && k <= Math.min(env.length - 1, f + r); k++) if (env[k] > v || (env[k] === v && k < f)) top = false;
    if (!top) continue;
    const a = Math.max(0, f - w), b = Math.min(env.length, f + w);
    const mean = (cum[b] - cum[a]) / (b - a);
    if (v < 1.6 * mean || (f - last) * hopSec < MIN_GAP_SEC) continue;
    out.push({ f, v: v - mean });
    last = f;
  }
  return out;
}

// ---------------- exact attack time ----------------

/**
 * Sample-level attack near `t`: the start of the steepest rise of the
 * short-term level. `x` is the signal the sound stands out in.
 */
function attackTime(x, sr, t) {
  const step = Math.max(1, Math.round(sr * 0.0005)), len = Math.round(sr * 0.002);
  const from = Math.max(0, Math.round((t - 0.04) * sr)), to = Math.min(x.length - len, Math.round((t + 0.025) * sr));
  const env = [];
  for (let i = from; i < to; i += step) {
    let s = 0;
    for (let k = 0; k < len; k++) s += x[i + k] * x[i + k];
    env.push(Math.sqrt(s / len));
  }
  if (env.length < 8) return t;
  // steepest rise over 4 ms, then back to where that rise began
  let best = 0, bi = -1;
  for (let i = 0; i + 8 < env.length; i++) { const d = env[i + 8] - env[i]; if (d > best) { best = d; bi = i; } }
  if (bi < 0) return t;
  const base = env[bi], top = env[bi + 8];
  let i = bi;
  while (i < bi + 8 && env[i] < base + 0.2 * (top - base)) i++;
  // a window's level rises once its END reaches the attack
  return Math.max(0, (from + i * step + len * 0.8) / sr);
}

function highPass(x, sr, hz) {
  const a = Math.exp(-2 * Math.PI * hz / sr);
  let y = x;
  for (let o = 0; o < 2; o++) {
    const z = new Float32Array(y.length);
    let px = 0, py = 0;
    for (let i = 0; i < y.length; i++) { py = a * (py + y[i] - px); px = y[i]; z[i] = py; }
    y = z;
  }
  return y;
}

// ---------------- sounds ----------------

/** Every attack in mono `x`, described but not yet named (tools/train_drums.mjs learns from these). */
export function findOnsets(x, sr) {
  const { flux, level, frames, hopSec } = spectralFlux(x, sr);
  const ref = {};
  const marks = [];
  for (const b of BAND_NAMES) {
    const ps = pickPeaks(flux[b], hopSec);
    ref[b] = quantile(ps.map((p) => p.v), 0.8) || 1;
    for (const p of ps) marks.push({ t: p.f * hopSec, b, v: p.v / ref[b] });
  }
  marks.sort((a, b) => a.t - b.t);
  const groups = [];
  for (const m of marks) {
    const g = groups[groups.length - 1];
    if (g && m.t - g.t0 <= MERGE_SEC) { g[m.b] = Math.max(g[m.b] || 0, m.v); g.marks.push(m); } else groups.push({ t0: m.t, [m.b]: m.v, marks: [m] });
  }
  const hp = highPass(x, sr, 5000);
  const at = (b, t) => level[b][Math.max(0, Math.min(frames - 1, Math.round(t / hopSec)))];
  const loud = Object.fromEntries(BAND_NAMES.map((b) => [b, quantile(level[b], 0.95)]));
  const onsets = [];
  for (const g of groups) {
    const main = g.marks.reduce((a, b) => (b.v > a.v ? b : a));
    const t = attackTime((g.high || 0) >= 0.25 ? hp : x, sr, main.t);
    // What the sound does in each band (dB): attack, what is left 30 and 90 ms
    // on, and how loud it is for this song. Then brightness and flux.
    const f = [], rise = {}, top = {};
    for (const b of BAND_NAMES) {
      top[b] = Math.max(at(b, t + 0.008), at(b, t + 0.016));
      rise[b] = top[b] - at(b, t - 0.015);
      f.push(rise[b], top[b] - at(b, t + 0.045), top[b] - at(b, t + 0.1), top[b] - loud[b]);
    }
    f.push(top.himid - top.high, top.mid - top.high);
    for (const b of BAND_NAMES) f.push(10 * Math.min(2, g[b] || 0));   // change against this song's usual hit
    // Flux alone also fires on beating tails; a real attack raises the level.
    if (Math.max(...Object.values(rise)) < 5) continue;
    const strength = Math.min(2, g.marks.reduce((v, m) => v + m.v, 0) / g.marks.length);
    const prev = onsets[onsets.length - 1];
    if (prev && t - prev.t < 0.04) { if (strength <= prev.strength) continue; onsets.pop(); }
    onsets.push({ t, strength, features: f, rings: top.high - at('high', t + 0.12) < 9 });
  }
  // One envelope for the beat tracker: drums dominate, melody helps.
  const env = new Float32Array(frames);
  for (const b of BAND_NAMES) for (let f = 0; f < frames; f++) env[f] += (b === 'low' ? 1.5 : 1) * Math.min(2, flux[b][f] / ref[b]);
  return { onsets, env, flux, hopSec };
}

// ---------------- beats ----------------

/**
 * Seconds per beat. Each band is compared with itself only: summed bands would
 * let a kick line up with a snare and favour 3/2 of the real tempo.
 */
function estimatePeriod(flux, frames, hopSec) {
  const maxLag = Math.min(frames - 1, Math.ceil(4 * 60 / MIN_BPM / hopSec) + 2);
  const ac = new Float64Array(maxLag + 1);
  for (const b of BAND_NAMES) {
    const mean = flux[b].reduce((s, v) => s + v, 0) / frames;
    const x = flux[b].map((v) => v - mean);
    const power = x.reduce((s, v) => s + v * v, 0) / frames || 1;
    for (let l = 1; l <= maxLag; l++) { let s = 0; for (let i = l; i < frames; i++) s += x[i] * x[i - l]; ac[l] += s / (frames - l) / power; }
  }
  const acAt = (l) => { const i = Math.floor(l); return i + 1 <= maxLag ? ac[i] + (ac[i + 1] - ac[i]) * (l - i) : 0; };
  let best = -Infinity, period = 0.5;
  for (let bpm = MIN_BPM; bpm <= MAX_BPM; bpm += 0.1) {
    const l = 60 / bpm / hopSec;
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 122) / 0.9) ** 2);
    const v = (acAt(l) + acAt(2 * l) + acAt(3 * l) + acAt(4 * l)) * prior;
    if (v > best) { best = v; period = 60 / bpm; }
  }
  return period;
}

/** Dynamic-programming beat tracker (Ellis 2007): times that sit on strong onsets a period apart. */
function trackBeats(env, hopSec, period) {
  const p = period / hopSec, n = env.length;
  const sd = Math.sqrt(env.reduce((a, b) => a + b * b, 0) / n) || 1;
  const score = new Float64Array(n), from = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    let best = 0, bj = -1;
    for (let j = Math.max(0, Math.round(i - 2 * p)); j <= i - p / 2; j++) {
      const v = score[j] - 100 * Math.log((i - j) / p) ** 2;
      if (v > best) { best = v; bj = j; }
    }
    score[i] = env[i] / sd + best;
    from[i] = bj;
  }
  let i = n - 1;
  for (let k = Math.max(0, Math.round(n - 1.5 * p)); k < n; k++) if (score[k] > score[i]) i = k;
  const beats = [];
  for (; i >= 0; i = from[i]) beats.push(i * hopSec);
  return beats.reverse();
}

/** Least-squares line through (i, beats[i]) with outliers dropped: {period, offset, spread}. */
function fitGrid(beats) {
  let use = beats.map((t, i) => [i, t]);
  let period = 0, offset = 0, dev = [];
  for (let round = 0; round < 3; round++) {
    const n = use.length;
    const mx = use.reduce((s, p) => s + p[0], 0) / n, my = use.reduce((s, p) => s + p[1], 0) / n;
    let sxy = 0, sxx = 0;
    for (const [x, y] of use) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; }
    period = sxy / sxx; offset = my - period * mx;
    dev = use.map(([x, y]) => Math.abs(y - offset - period * x));
    const lim = Math.max(0.012, 2.5 * median(dev));
    use = use.filter((_, k) => dev[k] <= lim);
    if (use.length < 8) break;
  }
  return { period, offset, spread: quantile(beats.map((t, i) => Math.abs(t - offset - period * i)), 0.7) };
}

/** Beat times pulled onto the sounds they belong to (within 40 ms). */
function snapToOnsets(beats, onsets) {
  let k = 0;
  return beats.map((t) => {
    while (k + 1 < onsets.length && Math.abs(onsets[k + 1].t - t) <= Math.abs(onsets[k].t - t)) k++;
    return onsets[k] && Math.abs(onsets[k].t - t) < 0.04 ? onsets[k].t : t;
  });
}

/** Which of 4 beats is the bar's first: kicks and crashes on 1 (and 3), snares on 2 and 4. */
function downbeatPhase(beats, onsets, period) {
  const score = new Array(BPB).fill(0);
  let k = 0;
  beats.forEach((t, i) => {
    while (k < onsets.length && onsets[k].t < t - period * 0.15) k++;
    for (let j = k; j < onsets.length && onsets[j].t <= t + period * 0.15; j++) {
      const o = onsets[j];
      const w = o.kind === 'kick' ? [1, -0.5, 0.6, -0.5] : o.kind === 'snare' ? [-0.8, 1, -0.8, 1] : o.kind === 'crash' ? [4, 0, 0, 0] : null;
      if (w) for (let p = 0; p < BPB; p++) score[p] += o.strength * w[(i - p + BPB) % BPB];
    }
  });
  return score.indexOf(Math.max(...score));
}

/** Index into DRUM_MODEL.classes of the best-scoring name for an attack. */
export function classify({ features }, weights = DRUM_MODEL.weights) {
  let pick = 0, best = -Infinity;
  weights.forEach((w, i) => {
    const v = features.reduce((s, x, k) => s + w[k] * Math.max(-40, Math.min(40, x)), w[features.length]);
    if (v > best) { best = v; pick = i; }
  });
  return pick;
}

/** {t, kind, strength}; an open hat still rings after 120 ms. */
function nameOnset(o) {
  const kind = DRUM_MODEL.classes[classify(o)];
  return { t: o.t, kind: kind === 'hat' && o.rings ? 'open_hat' : kind, strength: o.strength };
}

/** Of two sounds too close to be two hits, keep the drum, else the stronger (a note's release just before the beat). */
function dropEchoes(onsets) {
  const out = [];
  const weight = (o) => o.strength + (o.kind === 'tone' ? 0 : 10);
  for (const o of onsets) {
    const prev = out[out.length - 1];
    if (prev && o.t - prev.t < 0.06) { if (weight(o) > weight(prev)) out[out.length - 1] = o; } else out.push(o);
  }
  return out;
}

/**
 * analyzeAudio(channels, sampleRate) -> {duration, bpm, steady, beats: [sec],
 *   downbeat: index into beats, onsets: [{t, kind, strength}]}
 * kind: kick | snare | hat | open_hat | crash | tone (a pitched attack).
 * `steady` = one tempo fits the whole recording.
 */
export function analyzeAudio(channels, sampleRate) {
  const n = channels[0]?.length || 0;
  const duration = n / sampleRate;
  if (duration < 4) throw new Error('audio is shorter than 4 seconds');
  const x = new Float32Array(n);
  for (const c of channels) for (let i = 0; i < n; i++) x[i] += c[i] / channels.length;
  const found = findOnsets(x, sampleRate);
  const { env, flux, hopSec } = found;
  const onsets = dropEchoes(found.onsets.map(nameOnset));
  if (onsets.length < 8) throw new Error('no clear sounds found in this audio');
  let beats = snapToOnsets(trackBeats(env, hopSec, estimatePeriod(flux, env.length, hopSec)), onsets);
  if (beats.length < 8) throw new Error('no steady beat found in this audio');
  const g = fitGrid(beats);
  const steady = g.spread < 0.02;   // breaks and fade-outs may wander
  if (steady) {
    beats = [];
    for (let t = g.offset - Math.floor(g.offset / g.period) * g.period; t < duration; t += g.period) beats.push(t);
  } else {
    // a live take: follow it, smoothing single-beat jitter out of the ruler
    beats = beats.map((t, i) => (i && i < beats.length - 1 ? (beats[i - 1] + 2 * t + beats[i + 1]) / 4 : t));
  }
  const period = steady ? g.period : (beats[beats.length - 1] - beats[0]) / (beats.length - 1);
  return { duration, bpm: 60 / period, steady, beats, downbeat: downbeatPhase(beats, onsets, period), onsets };
}

// ---------------- MIDI + project ----------------

/** Tempo events that put the recording's first downbeat on a bar line, with tick 0 at second 0. */
function tempoFor(a) {
  const period = 60 / a.bpm, bar = period * BPB;
  let first = a.downbeat;
  // Lead-in = the audio before the first downbeat, as whole bars played a little slow or fast.
  while (a.beats[first] < bar * 0.6 && first + BPB < a.beats.length) first += BPB;
  const lead = a.beats[first];
  const leadBars = Math.max(1, Math.round(lead / bar));
  const us = (sec) => Math.max(1, Math.min(0xffffff, Math.round(sec * 1e6)));
  const out = [{ tick: 0, us: us(lead / (leadBars * BPB)) }];
  const t0 = leadBars * BPB * PPQ;
  if (a.steady) out.push({ tick: t0, us: us(period) });
  else for (let i = first; i + 1 < a.beats.length; i++) out.push({ tick: t0 + (i - first) * PPQ, us: us(a.beats[i + 1] - a.beats[i]) });
  return out;
}

/** The detected sounds as MIDI: unquantized drum notes under the measured tempo map. */
export function analysisToMidi(a, title = 'audio') {
  const tempos = tempoFor(a);
  const tempo = new TempoMap(PPQ, tempos);
  const drums = a.onsets.filter((o) => o.kind !== 'tone');
  const use = drums.length / a.duration < SPARSE_PER_SEC ? a.onsets : drums;
  const notes = use.map((o) => ev.note(Math.round(tempo.secToTick(o.t)), DRUM_CHANNEL, SOUND_NOTE[o.kind],
    Math.max(40, Math.min(124, Math.round(48 + 48 * o.strength))), PPQ / 8));
  const conductor = namedTrack(title, [ev.timeSignature(0, BPB, 4), ...tempos.map((t) => ev.tempoUs(t.tick, t.us))]);
  conductor.endTick = Math.round(tempo.secToTick(a.duration));
  return { format: 1, ppq: PPQ, tracks: [conductor, namedTrack('DETECTED', notes)] };
}

/**
 * importAudio(channels, sampleRate, {id, audio, file?, ...importSong opts})
 * -> {project, midi, analysis}. The caller stores the audio at
 * tracks/<id>/<audio> and writeMidi(midi) at <file>. `audio` must hold the
 * samples analysed here (or a sample-accurate copy): decoders disagree on how
 * much padding an MP3/AAC starts with, so store those decoded.
 */
export function importAudio(channels, sampleRate, opts) {
  const analysis = analyzeAudio(channels, sampleRate);
  const midi = analysisToMidi(analysis, opts.title || opts.id);
  const project = importSong(midi, { file: `loops/${opts.id}.mid`, ...opts });
  project.song = { file: project.song.file, audio: opts.audio, strip_drums: false, gesture_from: 'audio' };
  return { project, midi, analysis };
}

/** File types whose decoded start is unambiguous, so the original can be stored as is. */
export const isExactAudio = (name) => /\.(wav|ogg|flac)$/i.test(name);
export const isAudioName = (name) => /\.(wav|ogg|flac|mp3|m4a|aac|opus)$/i.test(name);

/**
 * The recording as the backing, plus any synth parts stacked on top
 * (`synth` = renderBacking output or null). Same sample rate for both.
 */
export function mixRecording(recording, synth) {
  if (!synth) return recording;
  return synth.map((s, c) => {
    const r = recording[c % recording.length];
    const out = new Float32Array(Math.max(s.length, r.length));
    for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, (r[i] || 0) + (s[i] || 0)));
    return out;
  });
}

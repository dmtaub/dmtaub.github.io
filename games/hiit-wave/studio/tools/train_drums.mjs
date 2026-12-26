#!/usr/bin/env node
// Learns studio/core/drum_model.js: how to tell kick, snare, hat and crash
// apart in a full mix, from songs whose drums we know. Only needed when the
// features in core/audio.js findOnsets change.
//
//   apt install fluidsynth fluid-soundfont-gm ffmpeg
//   node studio/tools/train_drums.mjs [--songs 4] [--soundfont FILE] [--write]
//
// Renders random beats with bass, chords and a lead through the soundfont's
// drum kits and our own synth, then fits a linear classifier. Prints accuracy
// on kits left out of the training; --write saves the model trained on all.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classify, findOnsets } from '../core/audio.js';
import { readChart } from '../core/chart_io.js';
import { TempoMap, ev, namedTrack, writeMidi } from '../core/midi.js';
import { rng } from '../core/rng.js';
import { renderBacking } from '../core/synth.js';

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i < 0 ? dflt : process.argv[i + 1]; };
const SONGS = Number(arg('--songs', 4));
const SOUNDFONT = arg('--soundfont', '/usr/share/sounds/sf2/FluidR3_GM.sf2');
const KITS = ['synth', 0, 8, 16, 24, 25, 32, 40];   // GM drum programs: standard, room, power, electronic, 808, jazz, brush
const CLASSES = ['kick', 'snare', 'hat', 'crash', 'tone'];
const SR = 44100, PPQ = 480, BARS = 16;

function randomSong(kit, k) {
  const r = rng('train', kit, k);
  const bpm = r.choice([92, 104, 118, 126, 140, 160]);
  const jitter = () => Math.round((r.random() - 0.5) * 0.016 * PPQ * bpm / 60);
  const drums = namedTrack('drums', kit === 'synth' ? [] : [ev.program(0, 9, kit)]);
  const bass = namedTrack('bass', [ev.program(0, 0, r.choice([33, 38, 34]))]);
  const chords = namedTrack('chords', [ev.program(0, 1, r.choice([29, 89, 89, 48, 4]))]);
  const lead = namedTrack('lead', [ev.program(0, 2, r.choice([81, 4, 73]))]);
  const hit = (tick, note, vel) => drums.events.push(ev.note(Math.max(0, tick + jitter()), 9, note, Math.min(127, Math.round(vel + (r.random() - 0.5) * 24)), 60));
  const kicks = r.choice([[0, 480, 960, 1440], [0, 960, 1200], [0, 720, 960, 1680], [0, 960]]);
  const hats = r.choice([[240, 720, 1200, 1680], [0, 240, 480, 720, 960, 1200, 1440, 1680]]);
  const chordVel = r.choice([0, 50, 80]), loud = r.choice([60, 85]), bassLen = r.choice([200, 230, 440]);
  for (let bar = 0; bar < BARS; bar++) {
    const t = bar * 4 * PPQ, root = [33, 29, 36, 31][bar % 4];
    if (bar % 4 === 0) hit(t, 49, 112);
    for (const h of hats) hit(t + h, r.random() < 0.12 ? 46 : 42, 80);
    for (const h of kicks) hit(t + h, 36, 104);
    for (const h of [480, 1440]) hit(t + h, 38, 104);
    for (let i = 0; i < 8; i += bassLen > 240 ? 2 : 1) if (r.random() < 0.8) bass.events.push(ev.note(t + i * 240, 0, root, loud, bassLen));
    if (chordVel) for (const n of [0, 7, 12]) chords.events.push(ev.note(t, 1, root + 24 + n, chordVel, 1800));
    for (let i = 0; i < 8; i++) if (r.random() < 0.5) lead.events.push(ev.note(t + i * 240, 2, root + 36 + r.choice([0, 3, 7, 10]), loud, 200));
  }
  return { format: 1, ppq: PPQ, tracks: [namedTrack('tempo', [ev.tempo(0, bpm)]), drums, bass, chords, lead] };
}

function renderSong(midi, kit, tmp) {
  const bytes = writeMidi(midi);
  if (kit === 'synth') return renderBacking(readChart(bytes), { channels: 1, sampleRate: SR })[0];
  const mid = path.join(tmp, 'song.mid'), wav = path.join(tmp, 'song.wav');
  fs.writeFileSync(mid, bytes);
  const run = (cmd, args) => {
    const r = spawnSync(cmd, args, { maxBuffer: 2 ** 30 });
    if (r.status !== 0) throw new Error(`${cmd}: ${r.error?.message || r.stderr}`);
    return r.stdout;
  };
  run('fluidsynth', ['-ni', '-r', String(SR), '-g', '0.6', '-o', 'synth.midi-bank-select=gs', '-F', wav, SOUNDFONT, mid]);
  const pcm = run('ffmpeg', ['-loglevel', 'error', '-i', wav, '-ac', '1', '-f', 'f32le', '-']);
  return new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length));
}

/** The loudest drum sounding with this onset names it. */
function truth(drums, t) {
  const notes = drums.filter((d) => Math.abs(d.t - t) < 0.02).map((d) => d.note);
  for (const [note, c] of [[49, 'crash'], [38, 'snare'], [36, 'kick'], [42, 'hat'], [46, 'hat']]) if (notes.includes(note)) return c;
  return 'tone';
}

function collect() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-train-'));
  const rows = [];
  try {
    for (const kit of KITS) for (let k = 0; k < SONGS * (kit === 'synth' ? 2 : 1); k++) {
      const midi = randomSong(kit, k);
      const tempo = TempoMap.fromMidi(midi);
      const drums = midi.tracks[1].events.filter((e) => e.type === 'note').map((e) => ({ t: tempo.tickToSec(e.tick), note: e.note }));
      for (const o of findOnsets(renderSong(midi, kit, tmp), SR).onsets) {
        rows.push({ kit, y: CLASSES.indexOf(truth(drums, o.t)), o, x: o.features.map((v) => Math.max(-40, Math.min(40, v))) });
      }
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  return rows;
}

/** Class-balanced softmax regression by gradient descent. Weights apply to raw features; the last one is the bias. */
function fit(rows) {
  const n = rows[0].x.length, C = CLASSES.length;
  const mean = new Array(n).fill(0), sd = new Array(n).fill(0);
  for (const r of rows) r.x.forEach((v, i) => { mean[i] += v / rows.length; });
  for (const r of rows) r.x.forEach((v, i) => { sd[i] += (v - mean[i]) ** 2 / rows.length; });
  for (let i = 0; i < n; i++) sd[i] = Math.sqrt(sd[i]) || 1;
  const z = rows.map((r) => [...r.x.map((v, i) => (v - mean[i]) / sd[i]), 1]);
  const count = CLASSES.map((_, c) => rows.filter((r) => r.y === c).length || 1);
  const w = CLASSES.map(() => new Float64Array(n + 1)), vel = CLASSES.map(() => new Float64Array(n + 1));
  for (let step = 0; step < 600; step++) {
    const grad = w.map((wc) => wc.map((v, i) => (i < n ? 2e-3 * v : 0)));
    z.forEach((x, k) => {
      const s = w.map((wc) => { let v = 0; for (let i = 0; i <= n; i++) v += wc[i] * x[i]; return v; });
      const top = Math.max(...s), e = s.map((v) => Math.exp(v - top)), sum = e.reduce((a, b) => a + b, 0);
      const y = rows[k].y, weight = 1 / (count[y] * C);
      for (let c = 0; c < C; c++) { const d = (e[c] / sum - (c === y ? 1 : 0)) * weight; for (let i = 0; i <= n; i++) grad[c][i] += d * x[i]; }
    });
    for (let c = 0; c < C; c++) for (let i = 0; i <= n; i++) { vel[c][i] = 0.9 * vel[c][i] - 0.5 * grad[c][i]; w[c][i] += vel[c][i]; }
  }
  return w.map((wc) => { const raw = Array.from({ length: n }, (_, i) => wc[i] / sd[i]); return [...raw, wc[n] - raw.reduce((s, v, i) => s + v * mean[i], 0)]; });
}

const right = (weights, r) => classify(r.o, weights) === r.y;

const rows = collect();
const hit = CLASSES.map(() => 0), all = CLASSES.map(() => 0);
for (const kit of KITS) {
  const w = fit(rows.filter((r) => r.kit !== kit));
  const held = rows.filter((r) => r.kit === kit);
  let ok = 0;
  for (const r of held) { const good = right(w, r); ok += good; hit[r.y] += good; all[r.y]++; }
  console.log(`kit ${kit} (not trained on): ${(100 * ok / held.length).toFixed(0)}% of ${held.length}`);
}
console.log(`unseen kits: ${CLASSES.map((c, i) => `${c} ${(100 * hit[i] / all[i]).toFixed(0)}%`).join(', ')}`);
if (process.argv.includes('--write')) {
  const w = fit(rows);
  console.log(`all kits, trained on: ${(100 * rows.filter((r) => right(w, r)).length / rows.length).toFixed(0)}%`);
  const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'core', 'drum_model.js');
  fs.writeFileSync(out, `// Generated by studio/tools/train_drums.mjs --write; do not edit.
// Linear scores over the features of audio.js findOnsets, bias last.
export const DRUM_MODEL = {
  classes: ${JSON.stringify(CLASSES).replace(/"/g, "'").replace(/,/g, ', ')},
  weights: [
${w.map((r) => `    [${r.map((v) => +v.toFixed(4)).join(', ')}],`).join('\n')}
  ],
};
`);
  console.log(`wrote ${out}`);
}

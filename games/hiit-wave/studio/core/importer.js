// Bring your own music. importSong: a whole MIDI song -> project (the song is
// kept as a file, gesture_source "song"; drum channel -> gesture onsets,
// sparse stretches -> rest sections, tempo preserved). importLoop: guess what a
// single-instrument loop is (role, bars, bpm) so it can be arranged.
// Recordings (WAV, MP3, ...) go through audio.js, which calls importSong.
import { DRUM_CHANNEL, TempoMap, midiEnd, timeSignature } from './midi.js';
import { drumOnsets, loopBars } from './arrange.js';
import { isGestureTrack } from './gestures.js';
import { SCHEMA_VERSION } from './project.js';

export const REST_DENSITY = 0.35;   // bars under 35% of the median onset count...
export const REST_MIN_BARS = 2;     // ...in runs of >= 2 bars become rest

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return 0;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Onset ticks -> [{kind, bars, intensity, startBar}] by per-bar density. */
export function detectSections(onsetTicks, endTick, bar) {
  const nbars = Math.max(1, Math.ceil(endTick / bar));
  const counts = new Array(nbars).fill(0);
  for (const t of new Set(onsetTicks)) counts[Math.min(Math.floor(t / bar), nbars - 1)]++;
  const med = median(counts.filter((c) => c > 0));
  const sparse = counts.map((c) => c < REST_DENSITY * med);
  const kinds = new Array(nbars).fill('work');
  for (let i = 0; i < nbars;) {
    if (!sparse[i]) { i++; continue; }
    let j = i;
    while (j < nbars && sparse[j]) j++;
    if (j - i >= REST_MIN_BARS) for (let k = i; k < j; k++) kinds[k] = 'rest';
    i = j;
  }
  const peak = Math.max(...counts) || 1;
  const out = [];
  for (let i = 0; i < nbars;) {
    let j = i;
    while (j < nbars && kinds[j] === kinds[i]) j++;
    const mean = counts.slice(i, j).reduce((a, b) => a + b, 0) / (j - i);
    const intensity = kinds[i] === 'rest' ? 0.15 : Math.round(Math.min(1, 0.3 + 0.7 * mean / peak) * 100) / 100;
    out.push({ kind: kinds[i], bars: j - i, intensity, startBar: i });
    i = j;
  }
  return out;
}

/**
 * importSong(midi, {id, title?, artist?, license?, credit?, source_url?,
 *   file? = "loops/<id>.mid", seed?, strip_drums?}) -> project.
 * The caller stores the MIDI bytes at tracks/<id>/<file>.
 */
export function importSong(midi, opts = {}) {
  const id = opts.id || 'imported';
  const [num] = timeSignature(midi);
  const ppq = midi.ppq;
  const bar = ppq * num;
  const tempo = TempoMap.fromMidi(midi);
  const hasDrums = midi.tracks.some((t) => !isGestureTrack(t) && t.events.some((e) => e.type === 'note' && e.channel === DRUM_CHANNEL));
  const onsets = drumOnsets(midi, 1, ppq, num);
  const secs = detectSections(onsets.map((o) => o.tick), midiEnd(midi), bar);
  const firstName = midi.tracks[0]?.name;
  const project = {
    version: SCHEMA_VERSION,
    meta: {
      id, title: opts.title || firstName || id, artist: opts.artist || '',
      license: opts.license || 'unknown', credit: opts.credit || '', source_url: opts.source_url || '',
    },
    seed: opts.seed ?? 0,
    ppq,
    key: 'A minor',
    song: { file: opts.file || `loops/${id}.mid`, strip_drums: !!opts.strip_drums, gesture_from: hasDrums ? 'drums' : 'onsets' },
    sections: secs.map((s) => ({
      kind: s.kind, bars: s.bars,
      bpm: Math.round(tempo.bpmAt(s.startBar * bar) * 100) / 100,
      intensity: s.intensity,
      backing: { generated: [], loops: [] },
      gesture_source: 'song',
    })),
    params: { defaults: { accent: 'source_velocity' } },
    edits: { easy: [], normal: [], hard: [] },
  };
  if (num !== 4) project.beats_per_bar = num;
  return project;
}

/** Role guess for one track's notes. */
function guessRole(notes, program) {
  if (!notes.length) return 'other';
  if (notes.every((n) => n.channel === DRUM_CHANNEL)) return 'drums';
  if (program !== null && program >= 32 && program <= 39) return 'bass';
  const pitches = notes.map((n) => n.note);
  const med = median(pitches);
  // polyphony: share of notes starting together with another note
  const starts = new Map();
  for (const n of notes) starts.set(n.tick, (starts.get(n.tick) || 0) + 1);
  const chordy = [...starts.values()].filter((c) => c >= 3).length / starts.size;
  if (chordy >= 0.3 || (program !== null && ((program >= 88 && program <= 95) || (program >= 48 && program <= 55)))) return 'chords';
  if (med < 50) return 'bass';
  if (med >= 60 || (program !== null && program >= 80 && program <= 87)) return 'lead';
  return 'other';
}

/**
 * importLoop(midi) -> {role, bars, bpm, track, tracks: [{index, name, role,
 *   notes, channel, program, low, high}]}. `track` = index of the busiest
 * track (null when the file has none with notes); `role` is that track's guess.
 */
export function importLoop(midi) {
  const tempo = TempoMap.fromMidi(midi);
  const tracks = [];
  midi.tracks.forEach((tr, index) => {
    const notes = tr.events.filter((e) => e.type === 'note');
    if (!notes.length) return;
    const prog = tr.events.find((e) => e.type === 'program');
    const program = prog ? prog.program : null;
    const pitches = notes.map((n) => n.note);
    tracks.push({ index, name: tr.name, role: guessRole(notes, program), notes: notes.length,
      channel: notes[0].channel, program, low: Math.min(...pitches), high: Math.max(...pitches) });
  });
  const busiest = tracks.reduce((a, b) => (b.notes > (a?.notes || 0) ? b : a), null);
  return {
    role: busiest?.role || 'other',
    bars: loopBars(midi),
    bpm: Math.round(tempo.bpmAt(0) * 100) / 100,
    track: busiest ? busiest.index : null,
    tracks,
  };
}

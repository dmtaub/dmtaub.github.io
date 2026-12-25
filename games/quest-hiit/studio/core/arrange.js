// Arrangement: project sections -> tempo map, section tick ranges, backing
// tracks (generated parts, tiled loops, an imported song) and the onsets each
// section's gestures come from. Pure; loop/song MIDI is passed in already parsed.
//
//   const a = arrange(project, new Map([["loops/groove.mid", parseMidi(bytes)]]))
//   a.tempo.tickToSec(a.sectionsTicks[1].start)
import { DRUM_CHANNEL, META, TempoMap, ev, midiEnd, namedTrack, parseMidi, tempoChanges, timeSignature } from './midi.js';
import { DRUM } from './gestures.js';
import { GENERATED_PARTS, beatsPerBar, bpmPair } from './project.js';
import { rng } from './rng.js';
import { drumPartOnsets, styledParts } from './styles.js';
import { chord, parseKey } from './theory.js';

// Progressions as scale degrees (0-based), one chord per bar.
const PROGRESSIONS = [[0, 5, 2, 6], [0, 3, 4, 0], [0, 6, 5, 6], [0, 5, 3, 4], [5, 3, 0, 4], [0, 2, 5, 4]];

export const PART_CHANNEL = { bass: 0, pad: 1, lead: 2, drums: DRUM_CHANNEL };
export const PART_PROGRAM = { bass: 38, pad: 89, lead: 81 }; // GM synth bass 1, warm pad, saw lead
export const ROLE_PROGRAM = { bass: 38, chords: 89, lead: 81, other: 4 };
const LOOP_CHANNELS = [3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15];
const CRASHES = new Set([49, 52, 55, 57]);

const asMidi = (x) => (x && x.tracks ? x : x ? parseMidi(x) : null);

/**
 * arrange(project, loopFiles) -> {
 *   ppq, beatsPerBar, tempo: TempoMap, tempoEvents: [{tick, us}],
 *   sectionsTicks: [{index, start, end, bars, kind, intensity}],
 *   backingTracks: [{name, role, events}],   // parseMidi-style tracks (never "G:")
 *   onsetsBySection: [null | [{tick, note, vel}]], // null = grid-generated gestures
 *   grooveBySection: [null | [{tick, note, vel}]], // gesture_source "drums": the drum part's hits
 *   crashTicks: [tick], endTick, warnings: [string] }
 * loopFiles: Map<file, parsed MIDI | Uint8Array> keyed as in studio.json.
 */
export function arrange(project, loopFiles = new Map()) {
  const ppq = project.ppq || 480;
  const bpb = beatsPerBar(project);
  const bar = ppq * bpb;
  const warnings = [];
  const getMidi = (file) => {
    const m = asMidi(loopFiles.get(file));
    if (!m) warnings.push(`missing file ${file}`);
    return m;
  };

  // sections
  const sectionsTicks = [];
  let t = 0;
  project.sections.forEach((s, index) => {
    sectionsTicks.push({ index, start: t, end: t + s.bars * bar, bars: s.bars, kind: s.kind, intensity: s.intensity ?? 0.5 });
    t += s.bars * bar;
  });
  let endTick = t;

  // song (imported whole MIDI): its tempo map wins over section bpm
  const song = project.song?.file ? getMidi(project.song.file) : null;
  const songScale = song ? ppq / song.ppq : 1;
  let tempoEvents;
  if (song) {
    tempoEvents = tempoChanges(song).map((c) => ({ tick: Math.round(c.tick * songScale), us: c.us }));
  } else {
    tempoEvents = [];
    project.sections.forEach((s, i) => {
      const [a, b] = bpmPair(s);
      const start = sectionsTicks[i].start;
      if (a === b) tempoEvents.push({ tick: start, us: usOf(a) });
      else {
        const beats = s.bars * bpb;
        for (let k = 0; k < beats; k++) tempoEvents.push({ tick: start + k * ppq, us: usOf(a + (b - a) * k / Math.max(beats - 1, 1)) });
      }
    });
  }
  if (!tempoEvents.some((e) => e.tick === 0)) tempoEvents.unshift({ tick: 0, us: tempoEvents[0]?.us || 500000 });
  const tempo = new TempoMap(ppq, tempoEvents);

  const backingTracks = [];
  // A recording is its own backing: its MIDI only holds the detected sounds.
  if (song && !project.song.audio) backingTracks.push(...songTracks(song, songScale, project.song));
  const generated = project.style
    ? styledParts(project, sectionsTicks, ppq, bpb, defaultParts(project))
    : generatedParts(project, sectionsTicks, ppq, bpb);
  backingTracks.push(...generated);
  const loopTracks = tileLoops(project, sectionsTicks, ppq, bpb, getMidi, warnings);
  backingTracks.push(...loopTracks.tracks);

  for (const tr of backingTracks) for (const e of tr.events) endTick = Math.max(endTick, e.tick + (e.dur || 0));

  // onsets per section
  let songOnsets = null;
  const onsetsBySection = project.sections.map((s, i) => {
    const src = s.gesture_source || 'generated';
    const { start, end } = sectionsTicks[i];
    if (src === 'song') {
      if (!song) return [];
      if (!songOnsets) songOnsets = drumOnsets(song, songScale, ppq, bpb);
      return songOnsets.filter((o) => o.tick >= start && o.tick < end);
    }
    const m = /^loop:(\d+)$/.exec(src);
    if (m) return loopTracks.onsets.get(`${i}:${m[1]}`) || [];
    return null;
  });

  // "drums" keeps the grid's pacing, but only where the generated drum part has a hit
  const grooveBySection = project.sections.map((s, i) => {
    const { start, end } = sectionsTicks[i];
    const hits = s.gesture_source === 'drums' ? drumPartOnsets(generated, start, end) : [];
    return hits.length ? hits : null;
  });

  const crashTicks = [];
  for (const tr of backingTracks) for (const e of tr.events) {
    if (e.type === 'note' && e.channel === DRUM_CHANNEL && CRASHES.has(e.note)) crashTicks.push(e.tick);
  }
  crashTicks.sort((a, b) => a - b);

  return { ppq, beatsPerBar: bpb, tempo, tempoEvents: tempo.changes(), sectionsTicks, backingTracks,
    onsetsBySection, grooveBySection, crashTicks: [...new Set(crashTicks)], endTick, warnings };
}

const usOf = (bpm) => Math.max(1, Math.min(0xffffff, Math.round(60000000 / bpm)));

// ---------------- song ----------------

function songTracks(song, scale, opts) {
  const out = [];
  song.tracks.forEach((tr, i) => {
    if (tr.name.startsWith('G:') || tr.name === 'SECTIONS') return;
    const events = [];
    for (const e of tr.events) {
      if (e.type === 'meta' && (e.meta === META.TEMPO || e.meta === META.TIME_SIGNATURE)) continue;
      if (e.type === 'note' && opts.strip_drums && e.channel === DRUM_CHANNEL) continue;
      const c = { ...e, tick: Math.round(e.tick * scale) };
      if (e.type === 'note') {
        c.dur = Math.max(1, Math.round(e.dur * scale));
        if (opts.gain !== undefined && opts.gain !== 1) c.vel = clampVel(e.vel * opts.gain);
      }
      events.push(c);
    }
    out.push({ name: tr.name || `song ${i}`, role: 'song', events });
  });
  return out;
}

const clampVel = (v) => Math.max(1, Math.min(127, Math.round(v)));

/** Drum-like onsets {tick, note, vel}: the drum channel, else the busiest track by beat position. */
export function drumOnsets(mid, scale, ppq, bpb) {
  const drums = [];
  for (const tr of mid.tracks) {
    if (tr.name.startsWith('G:')) continue;
    for (const e of tr.events) if (e.type === 'note' && e.channel === DRUM_CHANNEL) drums.push({ tick: Math.round(e.tick * scale), note: e.note, vel: e.vel });
  }
  if (drums.length) return drums.sort((a, b) => a.tick - b.tick || a.note - b.note);
  let best = [];
  for (const tr of mid.tracks) {
    if (tr.name.startsWith('G:')) continue;
    const ns = tr.events.filter((e) => e.type === 'note');
    if (new Set(ns.map((n) => n.tick)).size > new Set(best.map((n) => n.tick)).size) best = ns;
  }
  return pseudoDrums(best.map((n) => ({ tick: Math.round(n.tick * scale), vel: n.vel })), ppq, bpb);
}

/** Classify pitched onsets as kick/snare/crash by beat position (bar start after a gap = crash). */
export function pseudoDrums(notes, ppq, bpb) {
  const bar = ppq * bpb;
  const byTick = new Map();
  for (const n of notes) byTick.set(n.tick, Math.max(byTick.get(n.tick) || 0, n.vel));
  const out = [];
  let prev = -10 * bar;
  for (const tick of [...byTick.keys()].sort((a, b) => a - b)) {
    const pos = tick % bar;
    let note = DRUM.KICK;
    if (pos === 0 && tick - prev >= ppq * 2) note = DRUM.CRASH;
    else if (pos % ppq === 0 && Math.floor(pos / ppq) % 2 === 1) note = DRUM.SNARE;
    out.push({ tick, note, vel: byTick.get(tick) });
    prev = tick;
  }
  return out;
}

// ---------------- loops ----------------

/** Bars a loop spans: last note end (or end of track) rounded up to whole bars. */
export function loopBars(mid, trackIndex = null) {
  const [num] = timeSignature(mid);
  const bar = mid.ppq * num;
  const tracks = trackIndex === null || trackIndex === undefined ? mid.tracks : [mid.tracks[trackIndex]].filter(Boolean);
  let len = 0;
  for (const tr of tracks) for (const e of tr.events) if (e.type === 'note') len = Math.max(len, e.tick + e.dur);
  if (!len) len = midiEnd(mid);
  return Math.max(1, Math.ceil((len - mid.ppq / 8) / bar));
}

function tileLoops(project, sectionsTicks, ppq, bpb, getMidi, warnings) {
  const bar = ppq * bpb;
  const tracks = new Map(); // key -> track
  const onsets = new Map(); // "section:loop" -> onsets
  let nextCh = 0;
  project.sections.forEach((s, si) => {
    const { start, end } = sectionsTicks[si];
    (s.backing?.loops || []).forEach((l, li) => {
      const mid = getMidi(l.file);
      if (!mid) return;
      const role = l.role || 'other';
      const tIdx = l.track ?? null;
      const key = `${l.file}#${tIdx ?? '*'}:${role}`;
      if (!tracks.has(key)) {
        let channel = DRUM_CHANNEL;
        if (role !== 'drums') {
          if (nextCh >= LOOP_CHANNELS.length) warnings.push(`out of MIDI channels for loop ${key}; sharing`);
          channel = LOOP_CHANNELS[nextCh++ % LOOP_CHANNELS.length];
        }
        const tr = { name: `loop:${l.file}${tIdx === null ? '' : `#${tIdx}`}`, role, channel, events: [] };
        if (role !== 'drums') tr.events.push(ev.program(0, channel, ROLE_PROGRAM[role] ?? firstProgram(mid, tIdx) ?? 4));
        tracks.set(key, tr);
      }
      const tr = tracks.get(key);
      const scale = ppq / mid.ppq;
      const bars = l.bars || loopBars(mid, tIdx);
      const lenTicks = bars * bar;
      const src = [];
      const srcTracks = tIdx === null ? mid.tracks : [mid.tracks[tIdx]].filter(Boolean);
      for (const st of srcTracks) for (const e of st.events) {
        if (e.type !== 'note') continue;
        const isDrum = e.channel === DRUM_CHANNEL;
        if (isDrum !== (role === 'drums')) continue;
        const tick = Math.round(e.tick * scale);
        if (tick >= lenTicks) continue;
        src.push({ tick, note: e.note, vel: e.vel, dur: Math.max(1, Math.round(e.dur * scale)) });
      }
      const gain = l.gain ?? 1;
      const transpose = role === 'drums' ? 0 : (l.transpose || 0);
      const ons = [];
      for (let off = start; off < end; off += lenTicks) {
        for (const n of src) {
          const tick = off + n.tick;
          if (tick >= end) continue;
          const note = n.note + transpose;
          if (note < 0 || note > 127) continue;
          tr.events.push(ev.note(tick, tr.channel, note, clampVel(n.vel * gain), Math.min(n.dur, end - tick)));
          ons.push({ tick, note, vel: n.vel });
        }
      }
      ons.sort((a, b) => a.tick - b.tick);
      onsets.set(`${si}:${li}`, role === 'drums' ? ons : pseudoDrums(ons, ppq, bpb));
    });
  });
  for (const tr of tracks.values()) tr.events.sort((a, b) => a.tick - b.tick);
  return { tracks: [...tracks.values()].map((t) => ({ name: t.name, role: t.role, events: [ev.text(0, META.TRACK_NAME, t.name), ...t.events] })), onsets };
}

function firstProgram(mid, tIdx) {
  const tracks = tIdx === null ? mid.tracks : [mid.tracks[tIdx]].filter(Boolean);
  for (const tr of tracks) for (const e of tr.events) if (e.type === 'program') return e.program;
  return null;
}

// ---------------- generated parts (bass / pad / lead / drums) ----------------

/** Parts a section plays when it doesn't list any. */
const defaultParts = (project) => (project.song ? [] : GENERATED_PARTS);

function generatedParts(project, sectionsTicks, ppq, bpb) {
  const bar = ppq * bpb;
  const key = parseKey(project.key);
  const id = project.meta?.id || '';
  const parts = { bass: [], pad: [], lead: [], drums: [] };
  const used = new Set();
  const add = (part, tick, len, note, vel) => parts[part].push(ev.note(tick, PART_CHANNEL[part], note, vel, len));
  project.sections.forEach((s, si) => {
    const want = new Set(s.backing?.generated ?? defaultParts(project));
    want.forEach((p) => used.add(p));
    const start = sectionsTicks[si].start;
    const r = rng(project.seed ?? 0, id, 'backing', si);
    const prog = r.choice(PROGRESSIONS);
    const kind = s.kind, inten = s.intensity ?? 0.5;
    const slow = kind === 'rest';
    const arpShape = r.choice(['up', 'updown', 'skip']);
    for (let b = 0; b < s.bars; b++) {
      const t0 = start + b * bar;
      const deg = prog[(slow ? Math.floor(b / 2) : b) % prog.length];
      const ch = chord(key, deg, 52);
      if (want.has('bass')) {
        const broot = chord(key, deg, 33)[0];
        if (inten >= 0.6 && !slow) {
          for (let k = 0; k < bpb * 2; k++) {
            const n = broot + ((k % 4 === 3) && inten > 0.75 ? 12 : 0);
            add('bass', t0 + k * ppq / 2, ppq / 2 - 30, n, k % 2 === 0 ? 92 : 76);
          }
        } else if (inten >= 0.3 && !slow) {
          for (let k = 0; k < bpb; k++) add('bass', t0 + k * ppq, ppq - 40, broot, k % 2 === 0 ? 88 : 72);
        } else add('bass', t0, bar - 60, broot, 70);
      }
      if (want.has('pad') && (!slow || b % 2 === 0)) {
        const pv = kind !== 'work' ? Math.trunc(46 + 30 * (1 - inten)) : Math.trunc(40 + 18 * inten);
        const len = bar * (slow ? 2 : 1) - 20;
        for (const n of ch) add('pad', t0, len, n, pv);
      }
      if (want.has('lead')) {
        const tones = [...ch, ch[0] + 12].map((n) => n + 12);
        const seq = arpShape === 'updown' ? [...tones, ...tones.slice(1, -1).reverse()]
          : arpShape === 'skip' ? [tones[0], tones[2], tones[1], tones[3]] : tones;
        let step = 0, vel = 0;
        if (kind === 'work') { step = inten >= 0.75 ? ppq / 4 : ppq / 2; vel = Math.trunc(58 + 30 * inten); }
        else if (kind === 'warmup' || kind === 'cooldown') { step = ppq; vel = 56; }
        if (step) for (let k = 0; k < bar / step; k++) add('lead', t0 + k * step, step - 20, seq[k % seq.length], vel + (k % 4 === 0 ? 10 : 0));
      }
      if (want.has('drums')) {
        if (kind !== 'rest') {
          const hstep = inten >= 0.4 ? ppq / 2 : ppq;
          const n = bar / hstep;
          for (let k = 0; k < n; k++) {
            const note = hstep === ppq / 2 && k === n - 1 && b % 4 === 3 ? 46 : 42;
            add('drums', t0 + k * hstep, ppq / 8, note, k % 2 ? 50 : 64);
          }
          if (kind === 'work') add('drums', t0, ppq / 8, 36, 60);
        } else {
          add('drums', t0, ppq / 8, 51, 44);
          add('drums', t0 + 2 * ppq, ppq / 8, 51, 36);
        }
        if (b === 0 && si > 0) add('drums', t0, ppq, 49, 70);
      }
    }
  });
  const out = [];
  for (const p of GENERATED_PARTS) {
    if (!used.has(p)) continue;
    const events = [];
    if (PART_PROGRAM[p] !== undefined) events.push(ev.program(0, PART_CHANNEL[p], PART_PROGRAM[p]));
    out.push({ ...namedTrack(p, [...events, ...parts[p].map((e) => ({ ...e, tick: Math.round(e.tick), dur: Math.round(e.dur) }))]), role: p });
  }
  return out;
}

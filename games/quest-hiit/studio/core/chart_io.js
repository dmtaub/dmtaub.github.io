// chart.mid + track.json, per docs/CHART_FORMAT.md.
//
// chart.mid tracks, in order: CONDUCTOR (time signature + tempo), SECTIONS
// (markers "<kind> <intensity>"), backing tracks (song / generated parts /
// loops), then G:easy, G:normal, G:hard (channel = gesture, note = drum sound,
// velocity >= 100 accent, length = hold).
import { META, TempoMap, ev, midiEnd, namedTrack, parseMidi, timeSignature, trackEnd, writeMidi } from './midi.js';
import { DIFFICULTIES, GESTURE_COUNT } from './gestures.js';
import { drumsInBacking } from './project.js';

export const SECTIONS_TRACK = 'SECTIONS';
export const GESTURE_PREFIX = 'G:';

/** The chart as a MIDI object (before encoding). */
export function chartMidi(project, arrangement, gestures) {
  const { ppq, beatsPerBar, tempo } = arrangement;
  const conductor = namedTrack('CONDUCTOR', [
    ev.timeSignature(0, beatsPerBar, 4),
    ...tempo.changes().map((c) => ev.tempoUs(c.tick, c.us)),
  ]);
  conductor.endTick = arrangement.endTick;
  const sections = namedTrack(SECTIONS_TRACK, arrangement.sectionsTicks.map((s) =>
    ev.text(s.start, META.MARKER, `${s.kind} ${Number(s.intensity ?? 0.5).toFixed(2)}`)));
  const tracks = [conductor, sections];
  for (const tr of arrangement.backingTracks) tracks.push({ name: tr.name, events: tr.events });
  for (const d of DIFFICULTIES) {
    if (!gestures[d]) continue;
    tracks.push(namedTrack(GESTURE_PREFIX + d, [...gestures[d]].sort((a, b) => a.tick - b.tick)
      .map((e) => ev.note(e.tick, e.gesture, e.sound, e.vel, e.dur || 1))));
  }
  return { format: 1, ppq, tracks };
}

/** chart.mid bytes. */
export function buildChart(project, arrangement, gestures) {
  return writeMidi(chartMidi(project, arrangement, gestures));
}

/** Stats for track.json and the UI. */
export function chartStats(project, arrangement, gestures) {
  const tempo = arrangement.tempo;
  let end = arrangement.endTick;
  for (const d of DIFFICULTIES) for (const e of gestures[d] || []) end = Math.max(end, e.tick + (e.dur || 1));
  const used = tempo.changes().filter((c) => c.tick < end).map((c) => 60000000 / c.us);
  const work = arrangement.sectionsTicks.find((s) => s.kind === 'work');
  const counts = {};
  for (const d of DIFFICULTIES) if (gestures[d]) counts[d] = gestures[d].length;
  return {
    length_sec: round(tempo.tickToSec(end), 3),
    bpm_min: round(Math.min(...used), 2),
    bpm_max: round(Math.max(...used), 2),
    preview_start_sec: round(work ? tempo.tickToSec(work.start) : 0, 3),
    difficulties: DIFFICULTIES.filter((d) => gestures[d]),
    event_counts: counts,
    end_tick: end,
  };
}

const round = (x, n) => Math.round(x * 10 ** n) / 10 ** n;

/** track.json text (CHART_FORMAT.md keys first, then informational extras). */
export function trackJson(project, stats) {
  const m = project.meta || {};
  const imported = !!project.song || (project.sections || []).some((s) => (s.backing?.loops || []).length);
  const data = {
    id: m.id,
    title: m.title || m.id,
    artist: m.artist || '',
    level: m.level || 1,
    source: imported ? 'imported' : 'generated',
    preview_start_sec: stats.preview_start_sec,
    difficulties: stats.difficulties,
    length_sec: stats.length_sec,
    bpm_min: stats.bpm_min,
    bpm_max: stats.bpm_max,
    event_counts: stats.event_counts,
    license: m.license || 'unknown',
    credit: m.credit || '',
    source_url: m.source_url || '',
  };
  if (drumsInBacking(project)) data.drums_in_backing = true;
  return JSON.stringify(data, null, 2) + '\n';
}

/**
 * Open a chart.mid (ours or an old one): {ppq, beatsPerBar, tempo, sections:
 * [{tick, kind, intensity}], gestures: {d: [ev]}, backing: [track],
 * backingTracks (same), endTick, midi}. Gesture notes on channels > 13 are skipped.
 */
export function readChart(bytes) {
  const midi = bytes && bytes.tracks ? bytes : parseMidi(bytes);
  const tempo = TempoMap.fromMidi(midi);
  const sections = [];
  const gestures = {};
  const backing = [];
  for (const tr of midi.tracks) {
    if (tr.name === SECTIONS_TRACK) {
      for (const e of tr.events) {
        if (e.type !== 'meta' || ![META.MARKER, META.TEXT, META.CUE].includes(e.meta)) continue;
        const parts = (e.text || '').trim().split(/\s+/);
        if (!parts[0]) continue;
        const inten = parts.length > 1 ? Number(parts[1]) : 0.5;
        sections.push({ tick: e.tick, kind: parts[0], intensity: Number.isFinite(inten) ? inten : 0.5 });
      }
    } else if (tr.name.startsWith(GESTURE_PREFIX)) {
      const d = tr.name.slice(GESTURE_PREFIX.length).trim();
      gestures[d] = tr.events.filter((e) => e.type === 'note' && e.channel < GESTURE_COUNT)
        .map((e) => ({ tick: e.tick, dur: e.dur, gesture: e.channel, sound: e.note, vel: e.vel, locked: false }))
        .sort((a, b) => a.tick - b.tick || a.gesture - b.gesture);
    } else backing.push(tr);
  }
  sections.sort((a, b) => a.tick - b.tick);
  const [beatsPerBar] = timeSignature(midi);
  return { ppq: midi.ppq, beatsPerBar, tempo, sections, gestures, backing, backingTracks: backing,
    endTick: Math.max(0, ...backing.map(trackEnd)), midiEndTick: midiEnd(midi), midi };
}

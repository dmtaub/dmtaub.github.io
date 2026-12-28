// studio.json (schema v1): defaults, merging, validation. See docs/STUDIO.md.
import { DIFFICULTIES, GROUP_NAMES, SECTION_KINDS, expandGestures, toCode } from './gestures.js';
import { STYLE_NAMES } from './styles.js';

export const SCHEMA_VERSION = 1;
export const LICENSES = Object.freeze(['CC0', 'CC-BY-4.0', 'PD', 'own', 'unknown']);
export const LOOP_ROLES = Object.freeze(['drums', 'bass', 'chords', 'lead', 'other']);
export const GENERATED_PARTS = Object.freeze(['bass', 'pad', 'lead', 'drums']);
export const ACCENTS = Object.freeze(['downbeat', 'source_velocity', 'crash', 'none']);
export const REST_BEHAVIORS = Object.freeze(['steps', 'light_strikes', 'none']);
export const CURVES = Object.freeze(['flat', 'ramp', 'pyramid']);
export const EDIT_OPS = Object.freeze(['add', 'remove', 'move', 'change']);

/** Track folder names the dev server and the UI accept. */
export const TRACK_ID_RE = /^[a-z0-9_]+$/;
/** Files a project may keep in loops/: MIDI and recordings. */
export const LOOP_FILE_RE = /^loops\/[A-Za-z0-9_][A-Za-z0-9_.-]*\.(mid|wav|ogg|flac)$/;
/** Recordings only. Not MP3/AAC: see core/audio.js importAudio. */
const isAudioFile = (f) => LOOP_FILE_RE.test(f) && !f.endsWith('.mid');

const ALL_GROUPS = [...GROUP_NAMES];

/** Defaults. `section` = SectionParams, `workout` = WorkoutParams. */
export const defaults = Object.freeze({
  section: Object.freeze({
    density: 0.6,                 // 0..1 how busy the section's gestures are
    mix: Object.freeze({ straight: 1, hook: 1, uppercut: 1, block: 1, step: 1, duck: 1 }),
    alternation: 0.75,            // 0..1; chance of switching hands = 0.5 + 0.5 * alternation
    accent: 'downbeat',
    rest_behavior: 'steps',
    subdivision: 2,               // max grid per beat (1 quarters, 2 eighths, 4 sixteenths)
    stretch_bars: null,           // bars that stick to one main strike (4 | 8 | 16); null = by level
    palette: null,                // extension: optional gesture names/groups this section may use
  }),
  workout: Object.freeze({
    difficulty: Object.freeze({
      easy: Object.freeze({ density_scale: 1, same_hand_min_sec: 0.45, any_event_min_sec: 0.30,
        hook_gap_sec: 0.50, hook_min_sec: 0.36, combo_max: 1, combo_rest_sec: 0.40, duck_buffer_sec: 0.50, duck_rise_sec: 0.30,
        allow: Object.freeze(['straight', 'hook', 'uppercut', 'block', 'step']) }),
      normal: Object.freeze({ density_scale: 1, same_hand_min_sec: 0.30, any_event_min_sec: 0.15,
        hook_gap_sec: 0.44, hook_min_sec: 0.33, combo_max: 2, combo_rest_sec: 0.40, duck_buffer_sec: 0.50, duck_rise_sec: 0.30,
        allow: Object.freeze(ALL_GROUPS) }),
      hard: Object.freeze({ density_scale: 1, same_hand_min_sec: 0.30, any_event_min_sec: 0.12,
        hook_gap_sec: 0.33, hook_min_sec: 0.28, combo_max: 3, combo_rest_sec: 0.33, duck_buffer_sec: 0.50, duck_rise_sec: 0.30,
        allow: Object.freeze(ALL_GROUPS) }),
    }),
    lead_in_bars: 2,
    ease_in_bars: null,           // null = auto (the opening warmup, else 8 bars); 0 = off
    curve: 'flat',
  }),
  sectionTemplate: Object.freeze({
    kind: 'work', bars: 16, bpm: 120, intensity: 0.6,
    backing: Object.freeze({ generated: Object.freeze(['bass', 'pad', 'lead', 'drums']), loops: Object.freeze([]) }),
    gesture_source: 'generated',
  }),
});

const clone = (x) => JSON.parse(JSON.stringify(x));

/** A section object with defaults filled in (overrides shallow-merged). */
export function newSection(overrides = {}) {
  return { ...clone(defaults.sectionTemplate), ...clone(overrides) };
}

/** A fresh project: warmup, work, rest, work, cooldown with generated backing. */
export function newProject(opts = {}) {
  const id = opts.id || 'new_track';
  return {
    version: SCHEMA_VERSION,
    meta: { id, title: opts.title || id, artist: opts.artist || '', license: opts.license || 'own',
      credit: opts.credit || '', source_url: opts.source_url || '' },
    seed: opts.seed ?? 1,
    ppq: 480,
    key: 'A minor',
    sections: opts.sections ? clone(opts.sections) : [
      newSection({ kind: 'warmup', bars: 8, bpm: [110, 120], intensity: 0.3, params: { density: 0.3 } }),
      newSection({ kind: 'work', bars: 16, bpm: 124, intensity: 0.7, params: { density: 0.7 } }),
      newSection({ kind: 'rest', bars: 8, bpm: 110, intensity: 0.15, params: { density: 0.15 } }),
      newSection({ kind: 'work', bars: 16, bpm: 128, intensity: 0.8, params: { density: 0.8 } }),
      newSection({ kind: 'cooldown', bars: 8, bpm: [120, 104], intensity: 0.25, params: { density: 0.25 } }),
    ],
    params: { defaults: {} },
    edits: { easy: [], normal: [], hard: [] },
  };
}

/** SectionParams layers merged, later ones winning; `mix` merges per group. */
const mergeSection = (...layers) => ({ ...Object.assign({}, ...layers), mix: Object.assign({}, ...layers.map((l) => l.mix)) });

/** Effective SectionParams for section `i`: defaults <- params.defaults <- section.params. */
export function sectionParams(project, i) {
  return mergeSection(defaults.section, project.params?.defaults || {}, project.sections[i]?.params || {});
}

/** Effective WorkoutParams (difficulty entries merged per level). */
export function workoutParams(project) {
  const p = project.params || {};
  const diff = {};
  for (const d of DIFFICULTIES) diff[d] = { ...defaults.workout.difficulty[d], ...(p.difficulty?.[d] || {}) };
  return {
    lead_in_bars: p.lead_in_bars ?? defaults.workout.lead_in_bars,
    ease_in_bars: p.ease_in_bars ?? defaults.workout.ease_in_bars,
    curve: p.curve ?? defaults.workout.curve,
    difficulty: diff,
    defaults: mergeSection(defaults.section, p.defaults || {}),
  };
}

export const beatsPerBar = (project) => project.beats_per_bar || 4;

/** The <i> of a "loop:<i>" gesture source, else null. */
export function loopIndex(source) {
  const m = /^loop:(\d+)$/.exec(source || '');
  return m && Number(m[1]);
}

/** [start, end] bpm of a section. */
export function bpmPair(section) {
  const b = section.bpm ?? 120;
  return Array.isArray(b) ? [Number(b[0]), Number(b[b.length - 1])] : [Number(b), Number(b)];
}

/** Every MIDI file (relative to the track folder) the project needs: song + loops. See also audioFile. */
export function referencedFiles(project) {
  const s = new Set();
  if (project.song?.file) s.add(project.song.file);
  for (const sec of project.sections || []) for (const l of sec.backing?.loops || []) if (l.file) s.add(l.file);
  return [...s];
}

/** The recording this project plays over (relative to the track folder), or null. */
export const audioFile = (project) => project.song?.audio || null;

/** Do the gestures' own drum sounds also play in the backing? (Kept drums, a drum loop, the generated drums or a recording.) */
export function drumsInBacking(project) {
  const song = project.song;
  if (song && (song.audio || (!song.strip_drums && song.gesture_from === 'drums'))) return true;
  return (project.sections || []).some((s) => {
    if (s.gesture_source === 'drums') return (s.backing?.generated ?? (song ? [] : GENERATED_PARTS)).includes('drums');
    const li = loopIndex(s.gesture_source);
    return li !== null && s.backing?.loops?.[li]?.role === 'drums';
  });
}

/** validate() results on one line. */
export const problemText = (problems) => problems.map((p) => `${p.path}: ${p.message}`).join('; ');

/** Problems with a project: [{path, message}] (empty = valid). */
export function validate(project) {
  const out = [];
  const bad = (path, message) => out.push({ path, message });
  if (!project || typeof project !== 'object') return [{ path: '', message: 'not an object' }];
  if (project.version !== SCHEMA_VERSION) bad('version', `expected ${SCHEMA_VERSION}`);
  const m = project.meta || {};
  if (!m.id || !/^[a-z0-9_-]+$/i.test(m.id)) bad('meta.id', 'id must be letters, digits, _ or -');
  if (m.license && !LICENSES.includes(m.license)) bad('meta.license', `one of ${LICENSES.join(', ')}`);
  if (m.license === 'CC-BY-4.0' && !m.credit) bad('meta.credit', 'CC-BY needs a credit line');
  if (m.level !== undefined && !(Number.isInteger(m.level) && m.level >= 1)) bad('meta.level', 'integer >= 1');
  if (!Number.isInteger(project.seed)) bad('seed', 'integer');
  if (!Number.isInteger(project.ppq) || project.ppq < 24 || project.ppq > 32767) bad('ppq', '24..32767');
  if (project.key && !/^[A-G](#|b)?\s+(major|minor|dorian|phrygian|lydian|mixolydian)$/i.test(project.key)) {
    bad('key', '"<root> <mode>", e.g. "A minor"');
  }
  if (project.style !== undefined && !STYLE_NAMES.includes(project.style)) bad('style', `one of ${STYLE_NAMES.join(', ')}, or leave it out`);
  if (project.song?.audio && !isAudioFile(project.song.audio)) bad('song.audio', 'loops/<name>.wav, .ogg or .flac');
  if (!Array.isArray(project.sections) || !project.sections.length) bad('sections', 'at least one section');
  (project.sections || []).forEach((s, i) => {
    const p = `sections[${i}]`;
    if (!SECTION_KINDS.includes(s.kind)) bad(`${p}.kind`, `one of ${SECTION_KINDS.join(', ')}`);
    if (!Number.isInteger(s.bars) || s.bars < 1) bad(`${p}.bars`, 'positive integer');
    const [a, b] = bpmPair(s);
    if (!(a >= 20 && a <= 400 && b >= 20 && b <= 400)) bad(`${p}.bpm`, '20..400 or [start, end]');
    if (s.intensity !== undefined && !(s.intensity >= 0 && s.intensity <= 1)) bad(`${p}.intensity`, '0..1');
    for (const g of s.backing?.generated || []) if (!GENERATED_PARTS.includes(g)) bad(`${p}.backing.generated`, `unknown part ${g}`);
    (s.backing?.loops || []).forEach((l, j) => {
      if (!l.file) bad(`${p}.backing.loops[${j}].file`, 'required');
      if (l.role && !LOOP_ROLES.includes(l.role)) bad(`${p}.backing.loops[${j}].role`, `one of ${LOOP_ROLES.join(', ')}`);
    });
    const src = s.gesture_source || 'generated';
    const li = loopIndex(src);
    if (li !== null) {
      if (!s.backing?.loops?.[li]) bad(`${p}.gesture_source`, `no loop ${li} in this section`);
    } else if (src === 'song') {
      if (!project.song?.file) bad(`${p}.gesture_source`, '"song" needs project.song.file');
    } else if (!['generated', 'drums'].includes(src)) bad(`${p}.gesture_source`, 'generated | drums | loop:<index> | song');
    checkSectionParams(s.params || {}, `${p}.params`, bad);
  });
  const wp = project.params || {};
  checkSectionParams(wp.defaults || {}, 'params.defaults', bad);
  if (wp.curve !== undefined && !CURVES.includes(wp.curve)) bad('params.curve', CURVES.join(' | '));
  if (wp.lead_in_bars !== undefined && !(Number.isInteger(wp.lead_in_bars) && wp.lead_in_bars >= 0)) bad('params.lead_in_bars', 'integer >= 0');
  if (wp.ease_in_bars != null && !(Number.isInteger(wp.ease_in_bars) && wp.ease_in_bars >= 0)) bad('params.ease_in_bars', 'integer >= 0, or null for auto');
  for (const [d, v] of Object.entries(wp.difficulty || {})) {
    if (!DIFFICULTIES.includes(d)) { bad(`params.difficulty.${d}`, 'unknown difficulty'); continue; }
    for (const k of ['density_scale', 'same_hand_min_sec', 'any_event_min_sec']) {
      if (v[k] !== undefined && !(typeof v[k] === 'number' && v[k] >= 0)) bad(`params.difficulty.${d}.${k}`, 'number >= 0');
    }
    for (const g of v.allow || []) if (!GROUP_NAMES.includes(g)) bad(`params.difficulty.${d}.allow`, `unknown group ${g}`);
  }
  for (const [d, list] of Object.entries(project.edits || {})) {
    if (!DIFFICULTIES.includes(d)) { bad(`edits.${d}`, 'unknown difficulty'); continue; }
    (list || []).forEach((e, j) => {
      const p = `edits.${d}[${j}]`;
      if (!EDIT_OPS.includes(e.op)) bad(`${p}.op`, EDIT_OPS.join(' | '));
      if (!Number.isInteger(e.tick) || e.tick < 0) bad(`${p}.tick`, 'integer >= 0');
      if (toCode(e.gesture) === null) bad(`${p}.gesture`, 'gesture code 0..13 or name');
      if (e.op === 'move' && !Number.isInteger(e.to_tick)) bad(`${p}.to_tick`, 'required for move');
      if (e.to_gesture !== undefined && toCode(e.to_gesture) === null) bad(`${p}.to_gesture`, 'gesture code or name');
    });
  }
  return out;
}

function checkSectionParams(sp, p, bad) {
  if (sp.density !== undefined && !(sp.density >= 0 && sp.density <= 1)) bad(`${p}.density`, '0..1');
  if (sp.alternation !== undefined && !(sp.alternation >= 0 && sp.alternation <= 1)) bad(`${p}.alternation`, '0..1');
  if (sp.accent !== undefined && !ACCENTS.includes(sp.accent)) bad(`${p}.accent`, ACCENTS.join(' | '));
  if (sp.rest_behavior !== undefined && !REST_BEHAVIORS.includes(sp.rest_behavior)) bad(`${p}.rest_behavior`, REST_BEHAVIORS.join(' | '));
  if (sp.subdivision !== undefined && ![1, 2, 4].includes(sp.subdivision)) bad(`${p}.subdivision`, '1 | 2 | 4');
  if (sp.stretch_bars != null && ![4, 8, 16].includes(sp.stretch_bars)) bad(`${p}.stretch_bars`, '4 | 8 | 16, or null for the level\'s');
  for (const [k, v] of Object.entries(sp.mix || {})) {
    if (!GROUP_NAMES.includes(k)) bad(`${p}.mix.${k}`, 'unknown group');
    else if (!(typeof v === 'number' && v >= 0)) bad(`${p}.mix.${k}`, 'weight >= 0');
  }
  if (sp.palette) {
    try { expandGestures(sp.palette); } catch (e) { bad(`${p}.palette`, e.message); }
  }
}

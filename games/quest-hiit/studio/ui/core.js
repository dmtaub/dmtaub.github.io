// The one place the UI touches studio/core/. Loads the real modules (all or
// nothing, so a half-written core can't mix with the fakes) and normalises the
// few shapes the UI depends on. Runs in the page and in the render worker.

const MODULES = ["midi", "gestures", "project", "build", "importer", "audio", "chart_io", "synth", "wav", "rules"];
const OPTIONAL = new Set(["audio", "rules", "chart_io", "gestures"]);

let loaded = null;

export function loadCore() {
  if (!loaded) loaded = load();
  return loaded;
}

async function load() {
  const real = {};
  let error = null;
  for (const name of MODULES) {
    try {
      real[name] = await import(new URL(`../core/${name}.js`, import.meta.url).href);
    } catch (e) {
      if (!OPTIONAL.has(name)) { error = `core/${name}.js: ${e.message || e}`; break; }
      real[name] = {};
    }
  }
  if (!error) return wrap(real, false, null);
  const f = await import("./fake_core.js");
  const fake = { midi: f, gestures: {}, project: f, build: f, importer: f, audio: {}, chart_io: f, synth: f, wav: f, rules: {} };
  return wrap(fake, true, error);
}

function wrap(m, isFake, error) {
  const pick = (name) => {
    for (const mod of Object.values(m)) if (typeof mod[name] === "function") return mod[name];
    return null;
  };
  const c = {
    isFake,
    error,
    modules: m,
    parseMidi: m.midi.parseMidi,
    writeMidi: m.midi.writeMidi,
    TempoMap: m.midi.TempoMap,
    newProject: m.project.newProject,
    validate: m.project.validate || (() => []),
    defaults: m.project.defaults || {},
    buildTrack: m.build.buildTrack,
    importSong: m.importer.importSong,
    importLoop: m.importer.importLoop,
    // Recordings (null on the stand-in core)
    importAudio: m.audio.importAudio || null,
    mixRecording: m.audio.mixRecording || null,
    isAudioName: m.audio.isAudioName || (() => false),
    isExactAudio: m.audio.isExactAudio || (() => false),
    audioFile: m.project.audioFile || (() => null),
    readChart: m.chart_io.readChart || null,
    renderBacking: m.synth.renderBacking,
    renderGestures: m.synth.renderGestures,
    encodeWav: m.wav.encodeWav || pick("encodeWav"),
    checkRules: m.rules.checkRules || null,
    gestureNames: m.gestures.NAMES || m.gestures.names || null,
    groups: m.gestures.GROUP_NAMES || ["straight", "hook", "uppercut", "block", "step", "duck"],
    LICENSES: m.project.LICENSES || ["CC0", "CC-BY-4.0", "PD", "own", "unknown"],
    LOOP_ROLES: m.project.LOOP_ROLES || ["drums", "bass", "chords", "lead", "other"],
    GENERATED_PARTS: m.project.GENERATED_PARTS || ["bass", "pad", "lead", "drums"],
    ACCENTS: m.project.ACCENTS || ["downbeat", "source_velocity", "crash", "none"],
    REST_BEHAVIORS: m.project.REST_BEHAVIORS || ["steps", "light_strikes", "none"],
    STYLE_NAMES: m.styles?.STYLE_NAMES || [],
    CURVES: m.project.CURVES || ["flat", "ramp", "pyramid"],
    KINDS: m.gestures.SECTION_KINDS || ["warmup", "work", "rest", "cooldown"],
    newSection: m.project.newSection || ((o) => ({ kind: "work", bars: 16, bpm: 120, intensity: 0.6, backing: { generated: ["bass", "pad", "lead", "drums"], loops: [] }, gesture_source: "generated", ...o })),
  };
  const dsec = (c.defaults && c.defaults.section) || {};
  const dwk = (c.defaults && c.defaults.workout) || {};
  // Effective params (defaults merged), for showing in forms.
  c.sectionParams = m.project.sectionParams || ((p, i) => {
    const wd = p.params?.defaults || {}, sp = p.sections[i]?.params || {};
    return { ...dsec, ...wd, ...sp, mix: { ...(dsec.mix || {}), ...(wd.mix || {}), ...(sp.mix || {}) } };
  });
  c.workoutParams = m.project.workoutParams || ((p) => {
    const w = p.params || {}, diff = {};
    for (const d of ["easy", "normal", "hard"]) diff[d] = { ...(dwk.difficulty?.[d] || {}), ...(w.difficulty?.[d] || {}) };
    return { lead_in_bars: w.lead_in_bars ?? dwk.lead_in_bars ?? 2, curve: w.curve ?? dwk.curve ?? "flat", difficulty: diff,
      defaults: { ...dsec, ...(w.defaults || {}), mix: { ...(dsec.mix || {}), ...(w.defaults?.mix || {}) } } };
  });
  // Problems as strings, whatever shape core returns.
  const validate = c.validate;
  c.problems = (p) => {
    try {
      return (validate(p) || []).map((x) => (typeof x === "string" ? x : `${x.path ? x.path + ": " : ""}${x.message || JSON.stringify(x)}`));
    } catch (e) {
      return ["validate: " + e.message];
    }
  };
  return c;
}

// ---------------------------------------------------------- shape helpers

// Seconds <-> ticks over whatever the arrangement calls its tempo map.
export function tempoOf(arr) {
  const t = arr && (arr.tempo || arr.tempoMap);
  if (t && typeof t.tickToSec === "function") return t;
  const ppq = (arr && arr.ppq) || 480;
  return { tickToSec: (x) => (x / ppq) * 0.5, secToTick: (s) => (s / 0.5) * ppq, bpmAt: () => 120 };
}

// [{start, end, kind, intensity}] regardless of which spelling core uses.
export function sectionsOf(arr, project) {
  const raw = (arr && (arr.sectionsTicks || arr.sections)) || [];
  const out = raw.map((s, i) => {
    if (Array.isArray(s)) return { start: s[0], end: s[1], kind: project?.sections?.[i]?.kind || "work" };
    return {
      start: s.start ?? s.startTick ?? s.tick ?? 0,
      end: s.end ?? s.endTick ?? (s.start ?? s.tick ?? 0) + (s.length ?? s.ticks ?? 0),
      kind: s.kind || project?.sections?.[i]?.kind || "work",
      intensity: s.intensity ?? project?.sections?.[i]?.intensity,
    };
  });
  if (out.length || !project) return out;
  // Derive from bars (4/4) as a last resort.
  const ppq = project.ppq || 480;
  let t = 0;
  return project.sections.map((s) => {
    const r = { start: t, end: t + s.bars * ppq * 4, kind: s.kind, intensity: s.intensity };
    t = r.end;
    return r;
  });
}

export function endTickOf(arr, project) {
  const secs = sectionsOf(arr, project);
  return Math.max(arr?.endTick || 0, secs.length ? secs[secs.length - 1].end : 0);
}

export const ppqOf = (arr, project) => (arr && arr.ppq) || (project && project.ppq) || 480;

export function bytesOf(x) {
  if (!x) return null;
  if (x instanceof Uint8Array) return x;
  if (x instanceof ArrayBuffer) return new Uint8Array(x);
  if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
  return null;
}

export function trackJsonText(tj) {
  return typeof tj === "string" ? tj : JSON.stringify(tj, null, 2) + "\n";
}

// Uint8Array -> a fresh ArrayBuffer copy (safe to transfer with postMessage).
export function bufferOf(u8) {
  return bytesOf(u8).slice().buffer;
}

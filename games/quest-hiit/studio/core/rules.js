// Ergonomic rules, in one place. `applyRules` filters candidates greedily in
// time order (keeping every locked event), `checkRules` independently verifies
// a finished list (the tests run it on every generated chart).
//
// - Nothing in the first `lead_in_bars` bars (default 2).
// - Same-hand gap >= same_hand_min_sec (0.45 easy, 0.30 normal/hard). Blocks
//   occupy both hands; the gap after a block counts from the end of its hold.
// - Any two events >= any_event_min_sec apart (0.30 / 0.15 / 0.12), never on the same tick.
// - Steps at least 1 beat from any block (before, or after the hold), from other
//   steps and from ducks. A duck holds 1 beat; no block, step or duck starts during it.
//
// Events: {tick, dur, gesture, sound, vel, locked?}. `ctx` is a TempoMap, or
// {tempo: TempoMap, beatsPerBar}.
import { DRUM_SOUNDS, DUCK_HOLD_BEATS, defaultLength, handOf, isBlock, isDuck, isStep, isStrike, nameOf, otherHand } from './gestures.js';
import { defaults } from './project.js';

const EPS = 1e-9;

function resolve(difficulty, workoutParams, ctx) {
  const tempo = ctx?.tempo || ctx;
  if (!tempo || typeof tempo.tickToSec !== 'function') throw new Error('rules: need a TempoMap (ctx)');
  const bpb = ctx?.beatsPerBar || 4;
  const wp = workoutParams || defaults.workout;
  const dp = { ...defaults.workout.difficulty[difficulty], ...(wp.difficulty?.[difficulty] || {}) };
  const leadBars = wp.lead_in_bars ?? defaults.workout.lead_in_bars;
  return {
    tempo, ppq: tempo.ppq, handGap: dp.same_hand_min_sec, anyGap: dp.any_event_min_sec,
    leadIn: leadBars * bpb * tempo.ppq, leadBars,
  };
}

function timed(e, c) {
  const dur = e.dur || defaultLength(e.gesture, c.ppq);
  return { e, tick: e.tick, g: e.gesture, t: c.tempo.tickToSec(e.tick), end: c.tempo.tickToSec(e.tick + dur),
    beat: c.tempo.secPerBeatAt(e.tick) };
}

/** Why b (later or same time) cannot follow a; null if fine. 'hand' = only the hand gap. */
function conflict(a, b, c) {
  if (a.tick === b.tick) return 'same tick';
  const dt = b.t - a.t;
  if (dt < c.anyGap - EPS) return 'gap';
  const beat = b.beat;
  const ha = handOf(a.g), hb = handOf(b.g);
  if (ha <= 2 && hb <= 2 && (ha === hb || ha === 2 || hb === 2)) {
    const ref = isBlock(a.g) ? a.end : a.t;
    if (b.t - ref < c.handGap - EPS) return 'hand';
  }
  if ((isStep(a.g) && isBlock(b.g)) || (isBlock(a.g) && isStep(b.g))) {
    const ref = isBlock(a.g) ? a.end : a.t;
    if (b.t - ref < beat - EPS) return 'step-block';
  }
  if (isStep(a.g) && (isStep(b.g) || isDuck(b.g)) && dt < beat - EPS) return 'step';
  if (isDuck(a.g)) {
    if ((isStep(b.g) || isDuck(b.g)) && b.t < a.end + beat - EPS) return 'duck';
    if (isBlock(b.g) && b.t < a.end - EPS) return 'duck';
  }
  if (isBlock(a.g) && isDuck(b.g) && b.t < a.end - EPS) return 'block-duck';
  return null;
}

function conflicts(x, list, c, window) {
  // list sorted by t; binary search the first index with t >= x.t - window
  let lo = 0, hi = list.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (list[m].t < x.t - window) lo = m + 1; else hi = m; }
  const out = [];
  for (let i = lo; i < list.length && list[i].t <= x.end + window; i++) {
    const y = list[i];
    const r = y.t < x.t || (y.t === x.t && y.tick <= x.tick) ? conflict(y, x, c) : conflict(x, y, c);
    if (r) out.push(r);
  }
  return out;
}

function insertSorted(list, x) {
  let lo = 0, hi = list.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (list[m].t <= x.t) lo = m + 1; else hi = m; }
  list.splice(lo, 0, x);
}

/**
 * Keep the candidates that fit the rules, greedily in time order (ties: higher
 * `priority` first). Every locked event is kept as is; a candidate that would
 * conflict with one is dropped. A strike breaking only the same-hand gap is
 * flipped to the other hand when that fits. Returns events sorted by tick,
 * locked ones included; `priority` is not copied.
 */
export function applyRules(events, difficulty, workoutParams, locked = [], ctx) {
  const c = resolve(difficulty, workoutParams, ctx);
  const window = Math.max(4, c.handGap, c.anyGap) + 1;
  const kept = [];
  for (const l of locked) insertSorted(kept, timed({ ...l, locked: true }, c));
  const lockedTicks = new Set(kept.map((k) => k.tick));
  const cands = events.filter((e) => !e.locked || !lockedTicks.has(e.tick))
    .slice().sort((a, b) => a.tick - b.tick || (b.priority || 0) - (a.priority || 0) || a.gesture - b.gesture);
  for (const raw of cands) {
    if (raw.tick < c.leadIn) continue;
    const { priority, ...e } = raw;
    let x = timed(e, c);
    const why = conflicts(x, kept, c, window);
    if (why.length) {
      if (!isStrike(e.gesture) || why.some((w) => w !== 'hand')) continue;
      const flipped = timed({ ...e, gesture: otherHand(e.gesture) }, c);
      if (conflicts(flipped, kept, c, window).length) continue;
      x = flipped;
    }
    insertSorted(kept, x);
  }
  return kept.map((k) => k.e).sort((a, b) => a.tick - b.tick);
}

/**
 * Independent verification of a finished list. Returns problems
 * [{tick, gesture, rule, message}] (empty = ok).
 */
export function checkRules(events, difficulty, workoutParams, ctx) {
  const c = resolve(difficulty, workoutParams, ctx);
  const out = [];
  const evs = events.map((e) => timed(e, c)).sort((a, b) => a.tick - b.tick);
  evs.forEach((x, i) => {
    const bad = (rule, message) => out.push({ tick: x.tick, gesture: x.g, rule,
      message: `${nameOf(x.g)}@${x.t.toFixed(3)}s: ${message}` });
    if (x.tick < c.leadIn) bad('lead_in', `inside the first ${c.leadBars} bars`);
    if (!DRUM_SOUNDS.includes(x.e.sound)) bad('sound', `sound note ${x.e.sound} not a drum sound`);
    if (isDuck(x.g) && (x.e.dur || 0) < Math.round(c.ppq * DUCK_HOLD_BEATS)) bad('duck_hold', 'duck shorter than 1 beat');
    if (i && evs[i - 1].tick === x.tick) bad('same_tick', 'two events on one tick');
    else if (i && x.t - evs[i - 1].t < c.anyGap - 1e-6) bad('gap', `${(x.t - evs[i - 1].t).toFixed(3)}s after previous event`);
    for (let j = i - 1; j >= 0; j--) {
      const p = evs[j];
      if (x.t - p.end > 4 && x.t - p.t > 4) break;
      const ph = handOf(p.g), xh = handOf(x.g);
      if (ph <= 2 && xh <= 2 && (ph === xh || ph === 2 || xh === 2)) {
        const ref = isBlock(p.g) ? p.end : p.t;
        if (x.t - ref < c.handGap - 1e-6) bad('same_hand', `same hand ${(x.t - ref).toFixed(3)}s after ${nameOf(p.g)}`);
      }
      if ((isStep(p.g) && isBlock(x.g)) || (isBlock(p.g) && isStep(x.g))) {
        const ref = isBlock(p.g) ? p.end : p.t;
        if (x.t - ref < x.beat - 1e-6) bad('step_block', `within 1 beat of ${nameOf(p.g)}`);
      }
      if (isStep(p.g) && isStep(x.g) && x.t - p.t < x.beat - 1e-6) bad('step_step', `within 1 beat of ${nameOf(p.g)}`);
      if (isDuck(p.g) && !isStrike(x.g) && x.t < p.end - 1e-6) bad('duck_hold', 'during a duck hold');
    }
  });
  return out;
}

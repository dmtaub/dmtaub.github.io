// Ergonomic rules, in one place. `applyRules` filters candidates greedily in
// time order (keeping every locked event), `checkRules` independently verifies
// a finished list (the tests run it on every generated chart).
//
// The rules, and why: RULES.md. Their numbers: `defaults.workout` in project.js.
//
// Events: {tick, dur, gesture, sound, vel, locked?}. `ctx` is a TempoMap, or
// {tempo: TempoMap, beatsPerBar}.
import { DRUM_SOUNDS, DUCK_HOLD_BEATS, defaultLength, groupOf, handOf, isBlock, isDuck, isStep, isStraight, isStrike, nameOf, otherHand } from './gestures.js';
import { defaults } from './project.js';
import { firstIndex } from './search.js';

const EPS = 1e-9;
const MAX_TIRED = 0.3; // seconds of missing recovery that may add up before a longer gap is due
const MIN_COMBO_REST = 0.3;
const UPPERCUT_DUCK_BUFFERS = 2; // an uppercut stretches up: this many buffers before a duck

function resolve(difficulty, workoutParams, ctx) {
  const tempo = ctx?.tempo || ctx;
  if (!tempo || typeof tempo.tickToSec !== 'function') throw new Error('rules: need a TempoMap (ctx)');
  const bpb = ctx?.beatsPerBar || 4;
  const wp = workoutParams || defaults.workout;
  const dp = { ...defaults.workout.difficulty[difficulty], ...(wp.difficulty?.[difficulty] || {}) };
  const leadBars = wp.lead_in_bars ?? defaults.workout.lead_in_bars;
  return {
    tempo, ppq: tempo.ppq, handGap: dp.same_hand_min_sec, anyGap: dp.any_event_min_sec,
    hookGap: dp.hook_gap_sec, hookMin: Math.min(dp.hook_min_sec, dp.hook_gap_sec), comboMax: dp.combo_max, comboRest: dp.combo_rest_sec, duckBuffer: dp.duck_buffer_sec, duckRise: Math.min(dp.duck_rise_sec, dp.duck_buffer_sec),
    leadIn: leadBars * bpb * tempo.ppq, leadBars,
  };
}

function timed(e, c) {
  const dur = e.dur || defaultLength(e.gesture, c.ppq);
  return { e, tick: e.tick, g: e.gesture, t: c.tempo.tickToSec(e.tick), end: c.tempo.tickToSec(e.tick + dur),
    beat: c.tempo.secPerBeatAt(e.tick) };
}

/** The least seconds from strike a to strike b; `tire` limits how long that can go on. */
const strikeGap = (a, b, c) => (isStraight(a) && isStraight(b) ? 0 : c.hookMin);

/** Seconds to keep free between `g` and a duck after it. */
const duckLead = (g, c) => c.duckBuffer * (groupOf(g) === 'uppercut' ? UPPERCUT_DUCK_BUFFERS : 1);

/** Seconds to keep free between the end of a duck's hold and `g`: an uppercut rises out of it. */
const duckTail = (g, c) => (groupOf(g) === 'uppercut' ? c.duckRise : c.duckBuffer);

/** Why b (later or same time) cannot follow a; null if fine. 'hand' = only the hand gap. */
function conflict(a, b, c) {
  if (a.tick === b.tick) return 'same tick';
  const dt = b.t - a.t;
  if (isDuck(b.g) && dt < duckLead(a.g, c) - EPS) return 'duck';
  if (isDuck(a.g) && b.t - a.end < duckTail(b.g, c) - EPS) return 'duck';
  if (isStrike(a.g) && isStrike(b.g) && dt < strikeGap(a.g, b.g, c) - EPS) return 'recovery';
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
  if (isDuck(a.g) && (isStep(b.g) || isDuck(b.g)) && b.t < a.end + beat - EPS) return 'duck';
  if (isBlock(a.g) && isDuck(b.g) && b.t < a.end + c.duckBuffer - EPS) return 'duck';
  return null;
}

/** Every conflict of `x` with `list` (sorted by t). */
function conflicts(x, list, c, window) {
  const out = [];
  for (let i = firstIndex(list, (y) => y.t >= x.t - window); i < list.length && list[i].t <= x.end + window; i++) {
    const y = list[i];
    const r = y.t < x.t || (y.t === x.t && y.tick <= x.tick) ? conflict(y, x, c) : conflict(x, y, c);
    if (r) out.push(r);
  }
  return out;
}

/** The gap that ends a run of quick straights: a beat, within bounds. */
const comboRest = (x, c) => Math.min(c.comboRest, Math.max(MIN_COMBO_REST, x.beat * 0.95));

/**
 * How tired the body is after strike b, from what it was after strike a before
 * it: each hook or uppercut closer than hook_gap_sec to its neighbour adds what
 * is missing, any longer gap takes off what it has to spare.
 */
function tire(tired, a, b, c) {
  const spare = b.t - a.t - c.hookGap;
  return Math.max(0, tired - (spare < 0 && isStraight(a.g) && isStraight(b.g) ? 0 : spare));
}

/** Would `x` make a run in `list` (sorted by t) that is too long: quick straights, or hooks and uppercuts? */
function tooMuch(x, list, c) {
  if (!isStrike(x.g)) return false;
  const at = firstIndex(list, (y) => y.t > x.t);
  const fresh = c.hookGap + MAX_TIRED; // a gap after which nothing carries over
  const run = [x];
  for (const dir of [-1, 1]) {
    for (let i = dir < 0 ? at - 1 : at; i >= 0 && i < list.length; i += dir) {
      const y = list[i];
      const end = dir < 0 ? run[0] : run.at(-1);
      if (Math.abs(y.t - end.t) >= fresh) break;
      if (isStrike(y.g)) { if (dir < 0) run.unshift(y); else run.push(y); }
    }
  }
  const mine = run.indexOf(x);
  let tired = 0, combo = 1, from = 0;
  for (let i = 1; i < run.length; i++) {
    tired = tire(tired, run[i - 1], run[i], c);
    if (i >= mine && tired > MAX_TIRED + EPS) return true;
    if (run[i].t - run[i - 1].t < comboRest(run[i], c) - EPS) combo++;
    else { combo = 1; from = i; }
    if (combo > c.comboMax && from <= mine && i >= mine) return true;
  }
  return false;
}

/**
 * Drop strikes that would cost a move that matters more its place: applyRules
 * goes through time greedily, so without this a strike just before a block, a
 * duck, an uppercut or an on-beat hook would win. "More" is a higher
 * `priority`. Straights keep their combos; the hand gap can be solved by
 * flipping, except next to a block.
 */
export function makeRoom(events, difficulty, workoutParams, ctx) {
  const c = resolve(difficulty, workoutParams, ctx);
  const window = lookAhead(c);
  const kept = []; // from last to first
  for (const e of events.slice().sort((a, b) => b.tick - a.tick)) {
    const x = timed(e, c);
    let ok = true;
    for (let i = kept.length - 1; ok && isStrike(x.g) && i >= 0 && kept[i].t <= x.t + window; i--) {
      const y = kept[i];
      if (y.tick === x.tick || (y.e.priority || 0) <= (e.priority || 0)) continue;
      const why = conflict(x, y, c);
      ok = !(why === 'duck' || why === 'recovery' || (why && isBlock(y.g)));
    }
    if (ok) kept.push(x);
  }
  return kept.reverse().map((k) => k.e);
}

/** Seconds within which two events can conflict, at most. */
const lookAhead = (c) => Math.max(4, c.handGap, c.anyGap, c.hookGap, c.duckBuffer * UPPERCUT_DUCK_BUFFERS) + 1;

function insertSorted(list, x) {
  list.splice(firstIndex(list, (y) => y.t > x.t), 0, x);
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
  const window = lookAhead(c);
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
    if (tooMuch(x, kept, c)) continue;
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
  let combo = 0, tired = 0, lastStrike = null;
  evs.forEach((x, i) => {
    const bad = (rule, message) => out.push({ tick: x.tick, gesture: x.g, rule,
      message: `${nameOf(x.g)}@${x.t.toFixed(3)}s: ${message}` });
    if (x.tick < c.leadIn) bad('lead_in', `inside the first ${c.leadBars} bars`);
    if (!DRUM_SOUNDS.includes(x.e.sound)) bad('sound', `sound note ${x.e.sound} not a drum sound`);
    if (isDuck(x.g) && (x.e.dur || 0) < Math.round(c.ppq * DUCK_HOLD_BEATS)) bad('duck_hold', 'duck shorter than 1 beat');
    if (i && evs[i - 1].tick === x.tick) bad('same_tick', 'two events on one tick');
    else if (i && x.t - evs[i - 1].t < c.anyGap - 1e-6) bad('gap', `${(x.t - evs[i - 1].t).toFixed(3)}s after previous event`);
    if (isStrike(x.g)) {
      combo = lastStrike && x.t - lastStrike.t < comboRest(x, c) - 1e-6 ? combo + 1 : 1;
      if (combo > c.comboMax) bad('combo', `${combo} quick strikes in a row`);
      if (lastStrike && x.t - lastStrike.t < strikeGap(lastStrike.g, x.g, c) - 1e-6) {
        bad('recovery', `${(x.t - lastStrike.t).toFixed(3)}s after ${nameOf(lastStrike.g)}`);
      }
      tired = lastStrike ? tire(tired, lastStrike, x, c) : 0;
      if (tired > MAX_TIRED + 1e-6) bad('tired', 'hooks or uppercuts too fast for too long');
      lastStrike = x;
    }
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
      if (isDuck(p.g) && x.t - p.end < duckTail(x.g, c) - 1e-6) bad('duck_buffer', `${(x.t - p.end).toFixed(3)}s after a duck`);
      if (isDuck(x.g) && x.t - (isBlock(p.g) ? p.end : p.t) < duckLead(p.g, c) - 1e-6) bad('duck_buffer', `too soon after ${nameOf(p.g)}`);
    }
  });
  return out;
}

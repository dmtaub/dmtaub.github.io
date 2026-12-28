// What the player does when: the gradual opening, the density curve over the
// workout, and stretches that stick to one main strike and one extra (a block,
// steps or ducks), so the player always knows what they are doing. generate.js
// places the actual gestures.
import { G, GROUPS, defaultSound, isBlock, isDuck, isStrike } from './gestures.js';

// Share of hook stretches next to straight ones, at equal mix weights.
const HOOK_SHARE = [0.1, 0.5, 0.5];
// Per level (project meta.level): bars per stretch, and how many of its 4-bar
// phrases go by for each one closed with an uppercut (always 2 on easy).
const STRETCH_BARS = [8, 8, 4];
const CLOSE_EVERY = [2, 1, 1];
export const PHRASE_BARS = 4;
// Of an uppercut that closes a phrase or follows a duck: above the other
// strikes, so that they make room for it (rules.js makeRoom).
export const CLOSE_PRIORITY = 4;
// Opening stages per difficulty: one strike every `bars` bars, or `hits` per
// bar. Each lasts a third of the ease-in; the last third is ungated.
const EASE_STAGES = [
  [{ bars: 2, hits: 1 }, { bars: 1, hits: 1 }],
  [{ bars: 1, hits: 1 }, { bars: 1, hits: 2 }],
  [{ bars: 1, hits: 1 }, { bars: 1, hits: 2 }],
];
const EASE_AUTO_BARS = 8, EASE_MAX_BARS = 16;

/** Block codes among `codes`, in order. */
export const blocksIn = (codes) => [...codes].filter(isBlock).sort((a, b) => a - b);

/** Density multiplier for section `i` from the workout curve. */
export function curveScale(curve, arrangement, i) {
  const s = arrangement.sectionsTicks[i];
  const total = arrangement.sectionsTicks.at(-1).end || 1;
  const x = (s.start + s.end) / 2 / total;
  if (curve === 'ramp') return 0.8 + 0.4 * x;
  if (curve === 'pyramid') return 0.8 + 0.4 * (1 - Math.abs(2 * x - 1));
  return 1;
}

/**
 * The gradual opening, as tick -> null (not eased) | {index, on}: stage index
 * and whether a strike may land on that tick. Covers the first non-rest
 * section from the end of the lead-in: all of a warmup (up to EASE_MAX_BARS),
 * else EASE_AUTO_BARS; `ease_in_bars` overrides the length, 0 turns it off.
 */
export function easeIn(project, arr, wp, di) {
  const { ppq, beatsPerBar: bpb } = arr;
  const bar = ppq * bpb;
  const si = project.sections.findIndex((s) => s.kind !== 'rest');
  if (si < 0) return () => null;
  const { start, end } = arr.sectionsTicks[si];
  const from = Math.max(start, wp.lead_in_bars * bar);
  const room = Math.floor((end - from) / bar);
  const auto = project.sections[si].kind === 'warmup' ? EASE_MAX_BARS : EASE_AUTO_BARS;
  const bars = Math.min(room, wp.ease_in_bars ?? auto);
  if (bars < 1) return () => null;
  return (tick) => {
    const rel = tick - from;
    const b = Math.floor(rel / bar);
    if (rel < 0 || b >= bars) return null;
    const index = Math.floor((b * 3) / bars);
    const stage = EASE_STAGES[di][index];
    if (!stage) return null;
    const inBar = rel - b * bar;
    const beat2 = stage.hits > 1 && bpb >= 4 ? Math.floor(bpb / 2) * ppq : 0;
    return { index, on: b % stage.bars === 0 && (inBar === 0 || inBar === beat2) };
  };
}

/**
 * What each bar of a section is about: bar -> {main, block, step, duck, close}.
 * `main` is the base (left-hand) code of every strike, null when none is
 * allowed; at most one of `block` (its code, or null), `step` and `duck` is
 * set; `close` marks phrases that end on an uppercut. `turn` carries the hook
 * share from section to section, so stretches keep alternating.
 */
export function planStretches(s, sp, codes, di, level, r, turn) {
  const has = (base) => codes.has(base) || codes.has(base + 1);
  const wS = has(G.STRAIGHT_L) ? sp.mix.straight ?? 1 : 0;
  const wH = has(G.HOOK_L) ? sp.mix.hook ?? 1 : 0;
  const wU = has(G.UPPERCUT_L) ? sp.mix.uppercut ?? 1 : 0;
  const share = wS + wH > 0 ? (HOOK_SHARE[di] * wH) / (HOOK_SHARE[di] * wH + (1 - HOOK_SHARE[di]) * wS) : 0;
  const blocks = blocksIn(codes);
  const extras = [];
  if (blocks.length) extras.push('block');
  if (GROUPS.step.some((c) => codes.has(c))) extras.push('step');
  if (codes.has(G.DUCK)) extras.push('duck');
  const li = Math.min(level, STRETCH_BARS.length) - 1;
  const len = sp.stretch_bars ?? STRETCH_BARS[li];
  const first = extras.length ? r.int(extras.length) : 0;
  const plan = [];
  let cur = null;
  for (let b = 0; b < s.bars; b++) {
    if (b % len === 0) {
      let main = wS > 0 ? G.STRAIGHT_L : wH > 0 ? G.HOOK_L : wU > 0 ? G.UPPERCUT_L : null;
      if (wS > 0 && wH > 0) {
        turn.hook += share;
        if (turn.hook >= 1 - 1e-9) { turn.hook -= 1; main = G.HOOK_L; }
      }
      const extra = extras[(first + b / len) % extras.length];
      cur = { main, block: extra === 'block' ? r.choice(blocks) : null, step: extra === 'step', duck: extra === 'duck' };
    }
    const phrase = Math.floor(b / PHRASE_BARS);
    const close = wU > 0 && cur.main !== G.UPPERCUT_L && (phrase + 1) % (di === 0 ? 2 : CLOSE_EVERY[li]) === 0;
    plan.push({ ...cur, close });
  }
  return plan;
}

/**
 * End the phrases marked `close` on an uppercut: the last strike of the last
 * bar up to beat 4, which the ergonomic rules keep even before a block. A bar
 * with a duck is left alone: an uppercut may already rise out of the duck.
 */
export function closePhrases(out, from, plan, codes, start, ppq, bpb, resound) {
  const bar = ppq * bpb;
  const last = new Map();
  const duckBars = new Set(out.slice(from).filter((e) => isDuck(e.gesture)).map((e) => Math.floor((e.tick - start) / bar)));
  for (let i = from; i < out.length; i++) {
    const e = out[i];
    const b = Math.floor((e.tick - start) / bar);
    if (!isStrike(e.gesture) || e.eased || duckBars.has(b) || b % PHRASE_BARS !== PHRASE_BARS - 1 || !plan[b]?.close) continue;
    if (e.tick - start - b * bar > (bpb - 1) * ppq) continue;
    if (out.some((x) => x.tick === e.tick && !isStrike(x.gesture))) continue;
    if (!(last.get(b)?.tick > e.tick)) last.set(b, e);
  }
  for (const e of last.values()) {
    const g = G.UPPERCUT_L + (e.gesture & 1);
    e.gesture = codes.has(g) ? g : g ^ 1;
    e.priority = CLOSE_PRIORITY;
    if (resound) e.sound = defaultSound(e.gesture, e.tick, ppq, bpb);
  }
}

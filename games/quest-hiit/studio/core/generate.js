// Gesture generation: arrangement + params -> G:easy|normal|hard event lists.
// Deterministic by project.seed (+ meta.id, difficulty, section index), then
// project.edits are applied and locked (docs/STUDIO.md).
//
// Grid sections (gesture_source "generated"): strikes on the beat grid (up to
// `subdivision` per beat), blocks on phrase accents, steps mid-phrase, ducks
// at phrase ends. Groove sections ("drums") are the same, but a strike needs a
// hit of the generated drum part on its slot and takes its tick and sound:
// kicks and snares are favoured over hats, snares lean to hooks, toms to uppercuts. Onset sections ("song", "loop:<i>"): drum onsets map to
// gestures (kick -> straights alternating hands, snare -> hooks or crosses,
// toms -> uppercuts, crash -> blocks; hats and rides fill the gaps with
// straights), thinned per difficulty and placed on the onset's own tick, so
// a hit lands on the sound even when the player was off the grid.
// The opening eases in (EASE_STAGES): sparse, evenly spaced straights, then the
// section's own pattern.
// Rest sections follow `rest_behavior`. Then the ergonomic rules filter it all.
import { DIFFICULTIES, DRUM, G, GROUPS, defaultLength, defaultSound, expandGestures, isBlock, isStrike, toCode } from './gestures.js';
import { sectionParams, workoutParams } from './project.js';
import { applyRules } from './rules.js';
import { rng } from './rng.js';

// Per difficulty [easy, normal, hard] base rates; mix weights multiply them.
const RATE = {
  restStep: [0.6, 0.5, 0.3], restStrike: [0.5, 0.6, 0.7],
  blockPhrase: [0.45, 0.6, 0.7], blockMid: [0.15, 0.25, 0.3],
  stepMid: [0.35, 0.3, 0.25], duck: [0.2, 0.3, 0.35],
  hook: [0.06, 0.22, 0.28], uppercut: [0.04, 0.16, 0.22],
  snareHook: [0.1, 0.45, 0.6], tomUppercut: [0.3, 1, 1],
};
// Opening stages per difficulty: one strike every `bars` bars, or `hits` per
// bar. Each lasts a third of the ease-in; the last third is ungated.
const EASE_STAGES = [
  [{ bars: 2, hits: 1 }, { bars: 1, hits: 1 }],
  [{ bars: 1, hits: 1 }, { bars: 1, hits: 2 }],
  [{ bars: 1, hits: 1 }, { bars: 1, hits: 2 }],
];
const EASE_AUTO_BARS = 8, EASE_MAX_BARS = 16;
const MAX_SUBDIVISION = [1, 2, 4];
const ONSET_GRID = [1, 0.5, 0.25];          // beats
const ONSET_THIN_SEC = [0.5, 0.27, 0.15];
const ONSET_KEEP_OFF_MAIN = [0.35, 0.85, 1];
// Chance of a hat/ride onset becoming a hit where no other drum is near.
const ONSET_KEEP_HAT = [0.25, 0.5, 0.8];
// Groove sections: how likely each drum is to be punched, next to the grid's own rate.
const GROOVE_WEIGHT = { crash: 1.2, snare: 1.2, kick: 1.15, tom: 1.2, hat: 0.75 };
const HATS = { 42: DRUM.HAT_CLOSED, 44: DRUM.HAT_CLOSED, 46: DRUM.HAT_OPEN, 51: DRUM.RIDE, 53: DRUM.RIDE, 59: DRUM.RIDE };
const KICKS = new Set([35, 36]);
const SNARES = new Set([37, 38, 39, 40]);
const TOMS = { 41: DRUM.TOM_LOW, 43: DRUM.TOM_LOW, 45: DRUM.TOM_MID, 47: DRUM.TOM_MID, 48: DRUM.TOM_HIGH, 50: DRUM.TOM_HIGH };
const CRASHES = new Set([49, 52, 55, 57]);
const ACCENT_VEL = 104, BLOCK_VEL = 112, PLAIN_MAX = 96;

const clamp01 = (x) => Math.max(0, Math.min(1, x));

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

/** Codes a section may use on a difficulty: allow ∩ mix > 0 ∩ palette. */
function allowedCodes(sp, dp) {
  const allow = new Set(dp.allow || Object.keys(GROUPS));
  const pal = sp.palette ? expandGestures(sp.palette) : null;
  const out = new Set();
  for (const [grp, codes] of Object.entries(GROUPS)) {
    if (!allow.has(grp) || !((sp.mix?.[grp] ?? 1) > 0)) continue;
    for (const c of codes) if (!pal || pal.has(c)) out.add(c);
  }
  return out;
}

/** {easy, normal, hard}: [{tick, dur, gesture, sound, vel, locked}] */
export function generateGestures(project, arrangement) {
  return generateDetailed(project, arrangement).gestures;
}

/**
 * Like generateGestures, plus `unmatched` edits per difficulty (remove/move/
 * change whose target is not in the generated chart any more; a move or
 * change then still adds its result) and `generated` (before edits).
 */
export function generateDetailed(project, arrangement) {
  const wp = workoutParams(project);
  const ctx = { tempo: arrangement.tempo, beatsPerBar: arrangement.beatsPerBar };
  const gestures = {}, unmatched = {}, generated = {};
  for (const d of DIFFICULTIES) {
    const base = applyRules(clearBeforeBlocks(candidates(project, arrangement, d, wp), ctx, wp.difficulty[d]), d, wp, [], ctx);
    generated[d] = base;
    const r = applyEdits(base, project.edits?.[d] || [], arrangement);
    unmatched[d] = r.unmatched;
    const locked = r.events.filter((e) => e.locked);
    const free = r.events.filter((e) => !e.locked);
    gestures[d] = applyRules(free, d, wp, locked, ctx).map(clean);
  }
  return { gestures, unmatched, generated };
}

const clean = (e) => ({ tick: e.tick, dur: e.dur, gesture: e.gesture, sound: e.sound, vel: e.vel, locked: !!e.locked });

/**
 * Apply edits in order to an event list. Added / moved / changed events come
 * out `locked`. Returns {events, unmatched}.
 */
export function applyEdits(events, edits, { ppq = 480, beatsPerBar = 4 } = {}) {
  const out = events.map((e) => ({ ...e }));
  const unmatched = [];
  const find = (tick, g) => out.findIndex((x) => x.tick === tick && x.gesture === g);
  const make = (tick, g, e, from) => {
    const sameG = from && from.gesture === g;
    return {
      tick, gesture: g,
      sound: e.sound ?? (sameG ? from.sound : defaultSound(g, tick, ppq, beatsPerBar)),
      vel: e.accent === undefined ? (from ? from.vel : 90) : (e.accent ? Math.max(BLOCK_VEL, from?.vel || 0) : Math.min(PLAIN_MAX, from?.vel ?? 90)),
      dur: e.dur ?? (sameG ? from.dur : defaultLength(g, ppq)),
      locked: true,
    };
  };
  for (const e of edits) {
    const g = toCode(e.gesture);
    if (g === null) { unmatched.push(e); continue; }
    const i = find(e.tick, g);
    const from = i >= 0 ? out[i] : null;
    if (e.op === 'add') {
      const same = out.findIndex((x) => x.tick === e.tick);
      if (same >= 0) out.splice(same, 1);
      out.push(make(e.tick, g, e, null));
    } else if (e.op === 'remove') {
      if (i >= 0) out.splice(i, 1); else unmatched.push(e);
    } else if (e.op === 'move' || e.op === 'change') {
      if (i >= 0) out.splice(i, 1); else unmatched.push(e);
      const tick = e.op === 'move' ? e.to_tick : e.tick;
      const ng = toCode(e.to_gesture ?? g) ?? g;
      const same = out.findIndex((x) => x.tick === tick);
      if (same >= 0) out.splice(same, 1);
      out.push(make(tick, ng, e, from));
    } else unmatched.push(e);
  }
  out.sort((a, b) => a.tick - b.tick);
  return { events: out, unmatched };
}

/** Drop strikes too close before a block so the greedy filter keeps the block. */
function clearBeforeBlocks(cands, ctx, dp) {
  const gap = dp.same_hand_min_sec;
  const blocks = cands.filter((c) => isBlock(c.gesture)).map((c) => ctx.tempo.tickToSec(c.tick)).sort((a, b) => a - b);
  if (!blocks.length) return cands;
  return cands.filter((c) => {
    if (!isStrike(c.gesture)) return true;
    const t = ctx.tempo.tickToSec(c.tick);
    let lo = 0, hi = blocks.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (blocks[m] <= t) lo = m + 1; else hi = m; }
    return !(lo < blocks.length && blocks[lo] - t < gap + 0.02);
  });
}

function candidates(project, arr, difficulty, wp) {
  const di = DIFFICULTIES.indexOf(difficulty);
  const dp = wp.difficulty[difficulty];
  const { ppq, beatsPerBar: bpb } = arr;
  const bar = ppq * bpb;
  const id = project.meta?.id || '';
  const crashSet = new Set(arr.crashTicks || []);
  const out = [];
  const st = { hand: 1, lane: 0 };
  const ease = easeIn(project, arr, wp, di);
  const cand = (tick, gesture, sound, vel, priority, dur) => out.push({
    tick: Math.round(tick), gesture, sound, vel: Math.max(1, Math.min(127, Math.round(vel))),
    dur: dur || defaultLength(gesture, ppq), priority, locked: false,
  });
  project.sections.forEach((s, si) => {
    const sp = sectionParams(project, si);
    const r = rng(project.seed ?? 0, id, 'gest', difficulty, si);
    const { start } = arr.sectionsTicks[si];
    const dn = clamp01((sp.density ?? s.intensity ?? 0.5) * (dp.density_scale ?? 1) * curveScale(wp.curve, arr, si));
    const codes = allowedCodes(sp, dp);
    const has = (grp) => GROUPS[grp].some((c) => codes.has(c));
    const blocks = [...codes].filter(isBlock).sort((a, b) => a - b);
    const w = (grp) => (has(grp) ? sp.mix[grp] ?? 1 : 0);
    const pSame = 0.5 * (1 - clamp01(sp.alternation));
    const accent = sp.accent;
    const blockVel = (v) => (accent === 'none' ? PLAIN_MAX : v);
    const pickHand = () => { st.hand = r.random() < pSame ? st.hand : 1 - st.hand; return st.hand; };
    const strikeCode = (base, hand) => {
      const g = base + hand;
      return codes.has(g) ? g : codes.has(g ^ 1) ? g ^ 1 : null;
    };
    const step = () => {
      let g;
      if (st.lane !== 0) { st.lane = 0; g = G.STEP_CENTER; }
      else if (r.random() < 0.5) { st.lane = -1; g = G.STEP_LEFT; }
      else { st.lane = 1; g = G.STEP_RIGHT; }
      if (!codes.has(g)) { const alt = GROUPS.step.find((c) => codes.has(c)); g = alt; }
      return g;
    };
    const onsets = arr.onsetsBySection[si];
    const groove = arr.grooveBySection?.[si] ? gridHits(arr.grooveBySection[si], ppq / 4) : null;
    // Steps and ducks are placed by the bar; put them on the sound that is there.
    const onSound = (tick) => {
      let best = tick, d = ppq * ONSET_GRID[2] * ONSET_SNAP;
      for (const o of onsets || []) if (Math.abs(o.tick - tick) <= d) { d = Math.abs(o.tick - tick); best = o.tick; }
      return best;
    };

    for (let b = 0; b < s.bars; b++) {
      const t0 = start + b * bar;
      const phrase = b % 4;
      if (s.kind === 'rest') {
        if (sp.rest_behavior === 'steps' || sp.rest_behavior === 'light_strikes') {
          if (has('step') && b % 2 === 0 && r.random() < Math.min(0.95, RATE.restStep[di] * w('step'))) {
            const g = step();
            if (g !== undefined) cand(onSound(t0), g, DRUM.TOM_LOW, 80, 3);
          }
        }
        if (sp.rest_behavior === 'light_strikes' && has('straight')) {
          for (const beat of [0, 2]) {
            if (beat >= bpb || (b % 2 === 0 && beat === 0)) continue;
            if (r.random() >= RATE.restStrike[di] * (0.3 + dn)) continue;
            const g = strikeCode(G.STRAIGHT_L, pickHand());
            if (g !== null) cand(t0 + beat * ppq, g, DRUM.KICK, 76, 1);
          }
        }
        continue;
      }
      const eased = ease(t0);
      if (eased) {
        // only steps join the sparse strikes, from the second stage on
        if (eased.index > 0 && has('step') && phrase === 2 && r.random() < RATE.stepMid[di] * w('step')) {
          const g = step();
          if (g !== undefined) cand(onSound(t0), g, DRUM.TOM_LOW, 88, 4);
        }
        for (let beat = 0; beat < bpb && !onsets; beat++) {
          const tick = t0 + beat * ppq;
          if (!ease(tick).on) continue;
          const base = has('straight') ? G.STRAIGHT_L : strikeType(r, di, w);
          const g = base === null ? null : strikeCode(base, pickHand());
          if (g !== null) cand(tick, g, defaultSound(g, Math.round(tick), ppq, bpb), 80, 2);
        }
        continue;
      }
      // grid sections: blocks on phrase accents; all sections: steps mid-phrase, ducks at phrase ends
      if (!onsets && blocks.length && phrase === 0 && r.random() < RATE.blockPhrase[di] * (0.5 + dn) * w('block')) {
        const g = r.choice(blocks);
        cand(t0, g, defaultSound(g), blockVel(BLOCK_VEL), 5);
      }
      if (has('step') && phrase === 2 && r.random() < RATE.stepMid[di] * w('step')) {
        const g = step();
        if (g !== undefined) cand(onSound(t0), g, DRUM.TOM_LOW, 88, 4);
      } else if (!onsets && blocks.length && phrase === 2 && r.random() < RATE.blockMid[di] * (0.5 + dn) * w('block')) {
        const g = r.choice(blocks);
        cand(t0, g, defaultSound(g), blockVel(ACCENT_VEL), 5);
      }
      if (has('duck') && phrase === 3 && bpb >= 3 && r.random() < Math.min(0.95, RATE.duck[di] * w('duck'))) {
        cand(onSound(t0 + 2 * ppq), G.DUCK, DRUM.HAT_OPEN, accent === 'none' ? PLAIN_MAX : 96, 4, ppq);
      }
      if (onsets) continue;
      // strikes on the beat grid
      const spb = Math.min(sp.subdivision || 2, MAX_SUBDIVISION[di]);
      for (let slot = 0; slot < bpb * spb; slot++) {
        const k = slot % spb, beatIn = Math.floor(slot / spb);
        const onBeat = k === 0;
        let p;
        if (onBeat) {
          p = [0.22 + 0.45 * dn, 0.38 + 0.5 * dn, 0.55 + 0.45 * dn][di];
          if (beatIn === 0 || beatIn === 2) p += 0.1;
        } else {
          p = [0, Math.max(0, 0.35 * dn - 0.1), 0.15 + 0.5 * dn][di];
          if (spb === 4 && k % 2 === 1) p *= 0.4;
        }
        if (s.kind === 'warmup' || s.kind === 'cooldown') p *= 0.8;
        let tick = t0 + (slot * ppq) / spb;
        const hit = groove?.get(tick);
        if (groove) {
          if (!hit) continue;
          p *= GROOVE_WEIGHT[hit.k];
        }
        if (r.random() >= Math.min(p, 0.95)) continue;
        const hand = pickHand();
        let base = strikeType(r, di, w);
        if (hit?.k === 'snare' && r.random() < RATE.snareHook[di] * w('hook')) base = G.HOOK_L;
        if (hit?.k === 'tom' && r.random() < RATE.tomUppercut[di] * w('uppercut')) base = G.UPPERCUT_L;
        if (base === null) continue;
        const g = strikeCode(base, hand);
        if (g === null) continue;
        if (hit) tick = hit.n.tick;
        const hookAccent = (g === G.HOOK_L || g === G.HOOK_R) && r.random() < 0.4;
        let vel = Math.trunc(80 + 14 * dn);
        if (accent === 'crash') { if (crashSet.has(Math.round(tick))) vel = ACCENT_VEL; }
        else if (accent !== 'none' && ((slot === 0 && phrase === 0) || hookAccent)) vel = ACCENT_VEL;
        cand(tick, g, hit ? hitSound(hit) : defaultSound(g, Math.round(tick), ppq, bpb), vel, onBeat ? 2 : 1);
      }
    }
    if (onsets && s.kind !== 'rest') onsetCandidates(onsets, { di, dn, ppq, bpb, r, codes, blocks, w, accent, crashSet, pickHand, strikeCode, cand, tempo: arr.tempo, st, ease });
  });
  return out;
}

/** Base (left-hand) strike code, weighted by mix; null when no strike type is allowed. */
function strikeType(r, di, w) {
  const pH = RATE.hook[di] * w('hook');
  const pU = RATE.uppercut[di] * w('uppercut');
  const pS = (1 - RATE.hook[di] - RATE.uppercut[di]) * w('straight');
  const total = pH + pU + pS;
  if (total <= 0) return null;
  const x = r.random() * total;
  if (x < pH) return G.HOOK_L;
  if (x < pH + pU) return G.UPPERCUT_L;
  return G.STRAIGHT_L;
}

/** Fraction of a grid step an onset may be off and still snap to it. */
const ONSET_SNAP = 0.3;

const HIT_RANK = { crash: 5, snare: 4, kick: 3, tom: 2, hat: 1 };

/**
 * Map of grid tick -> {k: kind, n: onset}, one per grid line: crash > snare >
 * kick > tom > hat. Played (unquantized) performances, detected audio and swung
 * parts land a few ticks off the grid. The grid only selects: onsets within
 * ONSET_SNAP of a grid line compete for it and the rest (ghost notes, flams)
 * are dropped, but the hit keeps the winner's own tick.
 */
function gridHits(onsets, grid) {
  const snapTol = grid * ONSET_SNAP;
  const byTick = new Map();
  for (const n of onsets) {
    const k = CRASHES.has(n.note) ? 'crash' : SNARES.has(n.note) ? 'snare' : KICKS.has(n.note) ? 'kick' : TOMS[n.note] ? 'tom' : HATS[n.note] ? 'hat' : null;
    if (!k) continue;
    const tick = Math.round(n.tick / grid) * grid;
    if (Math.abs(n.tick - tick) > snapTol) continue;
    const cur = byTick.get(tick);
    if (!cur || HIT_RANK[k] > HIT_RANK[cur.k] || (HIT_RANK[k] === HIT_RANK[cur.k] && n.vel > cur.n.vel)) byTick.set(tick, { k, n });
  }
  return byTick;
}

/** The drum sound of a hit; a crash sounds as the kick under it (the crash is the blocks'). */
const hitSound = ({ k, n }) => (k === 'snare' ? DRUM.SNARE : k === 'tom' ? TOMS[n.note] : k === 'hat' ? HATS[n.note] : DRUM.KICK);

function onsetCandidates(onsets, o) {
  const { di, dn, ppq, bpb, r, codes, blocks, w, accent, crashSet, pickHand, strikeCode, cand, tempo, st, ease } = o;
  const grid = Math.round(ppq * ONSET_GRID[di]);
  const thin = ONSET_THIN_SEC[di] / (0.4 + dn);
  const keepOff = ONSET_KEEP_OFF_MAIN[di] * Math.min(1, dn / 0.6);
  const byTick = gridHits(onsets, grid);
  const lines = [...byTick.keys()].sort((a, b) => a - b);
  const isMain = (tick) => (tick % (ppq * bpb)) % (2 * ppq) === 0;
  // Choose the drums first, then let hats into the gaps they leave: a hat
  // never costs a kick or snare its hit.
  const chosen = [];
  let last = -1e9;
  for (const tick of lines) {
    const { k } = byTick.get(tick);
    const t = tempo.tickToSec(tick);
    const eased = ease(tick);
    if (eased ? !eased.on : k === 'hat' || t - last < thin) continue;
    if (!eased && k !== 'crash' && !isMain(tick) && r.random() >= keepOff) continue;
    chosen.push({ tick, t });
    last = t;
  }
  const keepHat = ONSET_KEEP_HAT[di] * Math.min(1, dn / 0.6);
  let next = 0;
  const hats = [];
  last = -1e9;
  for (const tick of lines) {
    if (byTick.get(tick).k !== 'hat' || ease(tick)) continue;
    const t = tempo.tickToSec(tick);
    while (next < chosen.length && chosen[next].t <= t) last = Math.max(last, chosen[next++].t);
    if (t - last < thin || (next < chosen.length && chosen[next].t - t < thin) || r.random() >= keepHat) continue;
    hats.push({ tick, t });
    last = t;
  }
  chosen.push(...hats);
  chosen.sort((a, b) => a.tick - b.tick);
  for (const { tick } of chosen) {
    const { k, n } = byTick.get(tick);
    const eased = ease(tick);
    let vel = Math.max(n.vel, 60);
    const isAccent = k === 'hat' ? false : accent === 'source_velocity' ? n.vel >= 100
      : accent === 'crash' ? crashSet.has(n.tick) || k === 'crash'
        : accent === 'downbeat' ? tick % (ppq * bpb * 4) === 0 : false;
    vel = isAccent ? Math.max(vel + 8, ACCENT_VEL) : Math.min(vel, PLAIN_MAX);
    let g = null, sound, pr;
    if (eased && codes.has(G.STRAIGHT_L) && codes.has(G.STRAIGHT_R)) {
      g = G.STRAIGHT_L + pickHand(); sound = k === 'snare' ? DRUM.SNARE : HATS[n.note] ?? DRUM.KICK; pr = 2;
    } else if (k === 'crash' && blocks.length) {
      g = r.choice(blocks); sound = defaultSound(g); vel = accent === 'none' ? PLAIN_MAX : Math.max(vel, ACCENT_VEL); pr = 5;
    } else {
      const hand = r.random() > 0.1 ? pickHand() : st.hand;
      if (k === 'snare') {
        const hooky = codes.has(G.HOOK_L + hand) && r.random() < Math.min(0.95, RATE.snareHook[di] * w('hook'));
        g = hooky ? G.HOOK_L + hand : strikeCode(G.STRAIGHT_L, 1);
        if (!hooky) st.hand = 1;
        sound = DRUM.SNARE; pr = 3;
      } else if (k === 'tom') {
        const up = r.random() < Math.min(1, RATE.tomUppercut[di] * w('uppercut'));
        g = (up ? strikeCode(G.UPPERCUT_L, hand) : null) ?? strikeCode(G.STRAIGHT_L, hand);
        sound = TOMS[n.note]; pr = 1;
      } else if (k === 'hat') {
        g = strikeCode(G.STRAIGHT_L, hand); sound = HATS[n.note]; pr = 0;
      } else {
        g = strikeCode(G.STRAIGHT_L, hand); sound = DRUM.KICK; pr = 2;
      }
      if (g === null) g = strikeCode(G.HOOK_L, hand) ?? strikeCode(G.UPPERCUT_L, hand);
    }
    if (g === null || g === undefined) continue;
    cand(n.tick, g, sound, vel, pr);
  }
}


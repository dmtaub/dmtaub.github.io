// Gesture generation: arrangement + params -> G:easy|normal|hard event lists.
// Deterministic by project.seed (+ meta.id, difficulty, section index), then
// project.edits are applied and locked (docs/STUDIO.md).
//
// How each `gesture_source` places its candidates:
// - "generated": strikes on the beat grid (up to `subdivision` per beat),
//   blocks on phrase accents, steps mid-phrase, ducks in a phrase's last bar.
// - "drums": the same, but a strike needs a hit of the generated drum part on
//   its slot and takes its tick and sound; kicks and snares win over hats.
// - "song", "loop:<i>": drum onsets become strikes (crash -> blocks; hats and
//   rides fill the gaps), thinned per difficulty. A hit takes the onset's own
//   tick, so it lands on the sound even when the player was off the grid.
//
// Every rule about what may follow what, and when, is written down in RULES.md:
// keep it up to date with this file, pacing.js and rules.js.
//
// pacing.js decides what each bar is about and eases the opening in. Rest
// sections follow `rest_behavior`. The ergonomic rules (rules.js) filter it all.
import { CRASHES, DIFFICULTIES, DRUM, G, GROUPS, defaultLength, defaultSound, expandGestures, handOf, isStrike, otherHand, toCode } from './gestures.js';
import { clampVel } from './midi.js';
import { CLOSE_PRIORITY, PHRASE_BARS, blocksIn, closePhrases, curveScale, easeIn, planStretches } from './pacing.js';
import { sectionParams, workoutParams } from './project.js';
import { applyRules, makeRoom } from './rules.js';
import { rng } from './rng.js';

// Per difficulty [easy, normal, hard] base rates; mix weights multiply them.
const RATE = {
  restStep: [0.6, 0.5, 0.3], restStrike: [0.5, 0.6, 0.7],
  stepMid: [0.35, 0.3, 0.25],               // while easing in
  // per phrase of a stretch that has the extra
  block: [0.75, 0.95, 1], blockMid: [0.25, 0.4, 0.5],
  step: [0.95, 0.9, 0.75], duck: [0.6, 0.9, 0.95],
};
// Chance that an uppercut rises out of a duck.
const RISE_CHANCE = 0.6;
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
const ACCENT_VEL = 104, BLOCK_VEL = 112, PLAIN_MAX = 96;

const clamp01 = (x) => Math.max(0, Math.min(1, x));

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
    const kept = applyRules(makeRoom(candidates(project, arrangement, d, wp), d, wp, ctx), d, wp, [], ctx);
    const base = applyRules(dealHands(kept), d, wp, [], ctx);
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

/**
 * Hands again, once the rules have thinned the strikes out: without this the
 * dropped ones leave the same side punching over and over. Each strike switches
 * hands or stays (`again`) as it did when it was proposed.
 */
function dealHands(events) {
  let last = null;
  return events.map((e) => {
    if (!isStrike(e.gesture)) return e;
    const hand = last === null || e.oneHand ? handOf(e.gesture) : e.again ? last : 1 - last;
    last = hand;
    return hand === handOf(e.gesture) ? e : { ...e, gesture: otherHand(e.gesture) }; // the sound is the song's: keep it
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
  const level = project.meta?.level || 1;
  const turn = { hook: 0 };
  const cand = (tick, gesture, sound, vel, priority, dur) => out.push({
    tick: Math.round(tick), gesture, sound, vel: clampVel(vel),
    dur: dur || defaultLength(gesture, ppq), priority, locked: false, eased: !!ease(tick),
  });
  project.sections.forEach((s, si) => {
    const sp = sectionParams(project, si);
    const r = rng(project.seed ?? 0, id, 'gest', difficulty, si);
    const { start } = arr.sectionsTicks[si];
    const dn = clamp01((sp.density ?? s.intensity ?? 0.5) * (dp.density_scale ?? 1) * curveScale(wp.curve, arr, si));
    const codes = allowedCodes(sp, dp);
    const has = (grp) => GROUPS[grp].some((c) => codes.has(c));
    const plan = planStretches(s, sp, codes, di, level, rng(project.seed ?? 0, id, 'stretch', difficulty, si), turn);
    const firstOut = out.length;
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
      return codes.has(g) ? g : GROUPS.step.find((c) => codes.has(c));
    };
    const onsets = arr.onsetsBySection[si];
    const groove = arr.grooveBySection?.[si] ? gridHits(arr.grooveBySection[si], ppq / 4) : null;
    // Steps and ducks are placed by the bar; put them on the sound that is there.
    const onSound = (tick) => {
      let best = tick, d = ppq * ONSET_GRID[2] * ONSET_SNAP;
      for (const o of onsets || []) if (Math.abs(o.tick - tick) <= d) { d = Math.abs(o.tick - tick); best = o.tick; }
      return best;
    };

    const sounds = groove || (onsets && gridHits(onsets, ppq / 4));
    // A duck loads the legs for an uppercut: often the next strike after it, on
    // the first beat (or half beat, if no drum sounds there) with time to rise.
    const rise = rng(project.seed ?? 0, id, 'rise', difficulty, si);
    const riseWithUppercut = (duck, t0) => {
      const g = strikeCode(G.UPPERCUT_L, 1 - st.hand);
      if (g === null || rise.random() >= RISE_CHANCE) return;
      const ready = arr.tempo.tickToSec(duck + ppq) + dp.duck_rise_sec - 1e-6;
      const slots = [];
      for (let k = 2; k < bpb * 2; k++) {
        const tick = t0 + (k * ppq) / 2;
        const hit = sounds?.get(tick);
        const at = hit ? hit.n.tick : tick;
        if ((hit || !sounds) && arr.tempo.tickToSec(at) >= ready) slots.push({ at, hit, off: k % 2 });
      }
      const slot = slots.find((x) => !x.off) || slots[0];
      if (!slot) return;
      st.hand = g % 2;
      cand(slot.at, g, slot.hit ? hitSound(slot.hit) : defaultSound(g), PLAIN_MAX, CLOSE_PRIORITY);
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
          const { main } = plan[b];
          const base = has('straight') ? G.STRAIGHT_L : main;
          const g = base === null ? null : strikeCode(base, pickHand());
          if (g !== null) cand(tick, g, defaultSound(g, Math.round(tick), ppq, bpb), 80, 2);
        }
        continue;
      }
      // grid sections: blocks on phrase accents; all sections: steps mid-phrase, ducks in the last bar
      const { main, block, step: steps, duck } = plan[b];
      if (!onsets && block !== null && phrase === 0 && r.random() < RATE.block[di] * w('block')) {
        cand(t0, block, defaultSound(block), blockVel(BLOCK_VEL), 5);
      }
      if (steps && phrase === 2 && r.random() < RATE.step[di] * w('step')) {
        const g = step();
        if (g !== undefined) cand(onSound(t0), g, DRUM.TOM_LOW, 88, 4);
      } else if (!onsets && block !== null && phrase === 2 && r.random() < RATE.blockMid[di] * (0.5 + dn) * w('block')) {
        cand(t0, block, defaultSound(block), blockVel(ACCENT_VEL), 5);
      }
      if (duck && phrase === 3 && bpb >= 3 && r.random() < Math.min(0.95, RATE.duck[di] * w('duck'))) {
        const at = onSound(t0);
        cand(at, G.DUCK, DRUM.HAT_OPEN, accent === 'none' ? PLAIN_MAX : 96, 4, ppq);
        riseWithUppercut(at, t0);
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
        if (main === null) continue;
        const g = strikeCode(main, hand);
        if (g === null) continue;
        if (hit) tick = hit.n.tick;
        let vel = Math.trunc(80 + 14 * dn);
        if (accent === 'crash') { if (crashSet.has(Math.round(tick))) vel = ACCENT_VEL; }
        else if (accent !== 'none' && slot === 0 && phrase === 0) vel = ACCENT_VEL;
        cand(tick, g, hit ? hitSound(hit) : defaultSound(g, Math.round(tick), ppq, bpb), vel, onBeat ? 2 : 1);
      }
    }
    if (onsets && s.kind !== 'rest') onsetCandidates(onsets, { di, dn, ppq, bpb, r, codes, plan, start, accent, crashSet, pickHand, strikeCode, cand, tempo: arr.tempo, st, ease });
    if (s.kind !== 'rest') closePhrases(out, firstOut, plan, codes, start, ppq, bpb, !onsets && !groove);
    for (const e of out.slice(firstOut)) if (isStrike(e.gesture)) e.oneHand = !codes.has(otherHand(e.gesture));
  });
  // for dealHands
  let last = null;
  for (const e of out.filter((x) => isStrike(x.gesture)).sort((a, b) => a.tick - b.tick)) {
    e.again = handOf(e.gesture) === last;
    last = handOf(e.gesture);
  }
  return out;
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
  const { di, dn, ppq, bpb, r, codes, plan, start, accent, crashSet, pickHand, strikeCode, cand, tempo, st, ease } = o;
  const blocks = blocksIn(codes);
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
    const bar = Math.max(0, Math.min(plan.length - 1, Math.floor((tick - start) / (ppq * bpb))));
    const barPlan = plan[bar];
    let vel = Math.max(n.vel, 60);
    const isAccent = k === 'hat' ? false : accent === 'source_velocity' ? n.vel >= 100
      : accent === 'crash' ? crashSet.has(n.tick) || k === 'crash'
        : accent === 'downbeat' ? tick % (ppq * bpb * 4) === 0 : false;
    vel = isAccent ? Math.max(vel + 8, ACCENT_VEL) : Math.min(vel, PLAIN_MAX);
    let g = null, sound, pr;
    if (eased && codes.has(G.STRAIGHT_L) && codes.has(G.STRAIGHT_R)) {
      g = G.STRAIGHT_L + pickHand(); sound = k === 'snare' ? DRUM.SNARE : HATS[n.note] ?? DRUM.KICK; pr = 2;
    } else if (k === 'crash' && blocks.length) {
      // one block direction per phrase
      g = barPlan.block ?? blocks[Math.floor(bar / PHRASE_BARS) % blocks.length];
      sound = defaultSound(g); vel = accent === 'none' ? PLAIN_MAX : Math.max(vel, ACCENT_VEL); pr = 5;
    } else {
      const hand = r.random() > 0.1 ? pickHand() : st.hand;
      g = barPlan.main === null ? null : strikeCode(barPlan.main, hand);
      sound = hitSound({ k, n }); pr = HIT_RANK[k] - 1;
    }
    if (g === null || g === undefined) continue;
    cand(n.tick, g, sound, vel, pr);
  }
}


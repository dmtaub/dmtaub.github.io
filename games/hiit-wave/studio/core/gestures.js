// Gesture vocabulary, mirroring scripts/core/gesture_codes.gd. In a chart's
// gesture track (G:<difficulty>) a note's CHANNEL is the gesture and its NOTE
// NUMBER is the GM drum sound played when it lands (docs/CHART_FORMAT.md).

export const GESTURE_PREFIX = 'G:';
export const isGestureTrack = (track) => (track.name || '').startsWith(GESTURE_PREFIX);

export const G = Object.freeze({
  STRAIGHT_L: 0, STRAIGHT_R: 1, HOOK_L: 2, HOOK_R: 3, UPPERCUT_L: 4, UPPERCUT_R: 5,
  BLOCK_HIGH: 6, BLOCK_LOW: 7, BLOCK_LEFT: 8, BLOCK_RIGHT: 9,
  STEP_LEFT: 10, STEP_RIGHT: 11, STEP_CENTER: 12, DUCK: 13, NONE: 15,
});

export const NAMES = Object.freeze([
  'straight_l', 'straight_r', 'hook_l', 'hook_r', 'uppercut_l', 'uppercut_r',
  'block_high', 'block_low', 'block_left', 'block_right',
  'step_left', 'step_right', 'step_center', 'duck',
]);
export const CODE = Object.freeze(Object.fromEntries(NAMES.map((n, i) => [n, i])));
export const GESTURE_COUNT = NAMES.length; // 14: codes 0..13

/** Gesture groups (SectionParams.mix keys, difficulty `allow`). */
export const GROUPS = Object.freeze({
  straight: [0, 1], hook: [2, 3], uppercut: [4, 5],
  block: [6, 7, 8, 9], step: [10, 11, 12], duck: [13],
});
export const GROUP_NAMES = Object.freeze(Object.keys(GROUPS));

export const Hand = Object.freeze({ LEFT: 0, RIGHT: 1, BOTH: 2, BODY: 3 });

export const DIFFICULTIES = Object.freeze(['easy', 'normal', 'hard']);
export const SECTION_KINDS = Object.freeze(['warmup', 'work', 'rest', 'cooldown']);

// Drum sounds: the only notes gesture tracks use (audio/drums/<note>.wav).
export const DRUM = Object.freeze({
  KICK: 36, SNARE: 38, HAT_CLOSED: 42, HAT_OPEN: 46,
  TOM_LOW: 41, TOM_MID: 45, TOM_HIGH: 48, CRASH: 49, RIDE: 51,
});
export const DRUM_SOUNDS = Object.freeze([36, 38, 42, 46, 41, 45, 48, 49, 51]);
export const DRUM_NAMES = Object.freeze({
  36: 'kick', 38: 'snare', 42: 'closed hat', 46: 'open hat', 41: 'low tom',
  45: 'mid tom', 48: 'high tom', 49: 'crash', 51: 'ride',
});

/** GM crash and splash cymbals. */
export const CRASHES = Object.freeze(new Set([49, 52, 55, 57]));

export const ACCENT_VELOCITY = 100; // velocity >= this = accent
export const DUCK_HOLD_BEATS = 1;
export const BLOCK_HOLD_BEATS = 0.5;

export const isStrike = (g) => g >= 0 && g <= G.UPPERCUT_R;
export const isStraight = (g) => g === G.STRAIGHT_L || g === G.STRAIGHT_R;
export const isBlock = (g) => g >= G.BLOCK_HIGH && g <= G.BLOCK_RIGHT;
export const isStep = (g) => g >= G.STEP_LEFT && g <= G.STEP_CENTER;
export const isBody = (g) => g >= G.STEP_LEFT && g <= G.DUCK;
export const isDuck = (g) => g === G.DUCK;
export const isHeld = (g) => isBlock(g) || isDuck(g);

/** Hand.LEFT / RIGHT for strikes, BOTH for blocks, BODY for steps and duck. */
export function handOf(g) {
  if (isStrike(g)) return g % 2;
  if (isBlock(g)) return Hand.BOTH;
  return Hand.BODY;
}

/** Same strike type, other hand (non-strikes unchanged). */
export const otherHand = (g) => (isStrike(g) ? g ^ 1 : g);

export function groupOf(g) {
  for (const [k, v] of Object.entries(GROUPS)) if (v.includes(g)) return k;
  return null;
}

export const nameOf = (g) => NAMES[g] ?? 'invalid';

/** Gesture code from a code, a name ("hook_l") or null. */
export function toCode(x) {
  if (typeof x === 'number') return x >= 0 && x < GESTURE_COUNT ? x : null;
  if (typeof x === 'string') {
    if (x in CODE) return CODE[x];
    if (/^\d+$/.test(x)) return toCode(Number(x));
  }
  return null;
}

/** Names and/or group names -> Set of codes. Throws on an unknown name. */
export function expandGestures(names) {
  const out = new Set();
  for (const n of names) {
    if (GROUPS[n]) GROUPS[n].forEach((c) => out.add(c));
    else if (n in CODE) out.add(CODE[n]);
    else throw new Error(`unknown gesture: ${n}`);
  }
  return out;
}

/** Hold length in ticks: duck 1 beat, blocks 1/2 beat, strikes and steps 1/8 beat. */
export function defaultLength(g, ppq) {
  if (isDuck(g)) return Math.round(ppq * DUCK_HOLD_BEATS);
  if (isBlock(g)) return Math.round(ppq * BLOCK_HOLD_BEATS);
  return Math.max(1, Math.floor(ppq / 8));
}

/**
 * Default drum sound for a gesture: straights kick (snare on beats 2 and 4),
 * hooks snare, uppercuts toms (45 L / 48 R), blocks crash (block_low ride),
 * steps low tom, duck open hat.
 */
export function defaultSound(g, tick = 0, ppq = 480, beatsPerBar = 4) {
  if (g === G.HOOK_L || g === G.HOOK_R) return DRUM.SNARE;
  if (g === G.UPPERCUT_L) return DRUM.TOM_MID;
  if (g === G.UPPERCUT_R) return DRUM.TOM_HIGH;
  if (g === G.BLOCK_LOW) return DRUM.RIDE;
  if (isBlock(g)) return DRUM.CRASH;
  if (isStep(g)) return DRUM.TOM_LOW;
  if (isDuck(g)) return DRUM.HAT_OPEN;
  const pos = tick % (ppq * beatsPerBar);
  const onBeat = pos % ppq === 0;
  return onBeat && Math.floor(pos / ppq) % 2 === 1 ? DRUM.SNARE : DRUM.KICK;
}

// Lane layout and colours for the 14 gestures. Codes mirror
// scripts/core/gesture_codes.gd (channel = gesture); names come from core
// gestures.js when it exports them, else this fallback list.

export const NAMES = [
  "straight_l", "straight_r", "hook_l", "hook_r", "uppercut_l", "uppercut_r",
  "block_high", "block_low", "block_left", "block_right",
  "step_left", "step_right", "step_center", "duck",
];
export const LANES = NAMES.length;

export const COLORS = {
  left: "#38d6f0",
  right: "#f048c8",
  block: "#f2d23c",
  step: "#5ee07a",
  duck: "#ff9a3c",
};

export function colorOf(g) {
  if (g <= 5) return g % 2 === 0 ? COLORS.left : COLORS.right;
  if (g <= 9) return COLORS.block;
  if (g <= 12) return COLORS.step;
  return COLORS.duck;
}

export function groupOf(g) {
  if (g <= 1) return "straight";
  if (g <= 3) return "hook";
  if (g <= 5) return "uppercut";
  if (g <= 9) return "block";
  if (g <= 12) return "step";
  return "duck";
}
export const GROUPS = ["straight", "hook", "uppercut", "block", "step", "duck"];

export const isHeld = (g) => g >= 6 && g <= 9 || g === 13;

// Default GM drum sound for a gesture added by hand.
export function defaultSound(g) {
  if (g <= 1) return 36;      // kick
  if (g <= 3) return 38;      // snare
  if (g <= 5) return 45;      // low tom
  if (g <= 9) return 49;      // crash
  if (g <= 12) return 42;     // closed hat
  return 51;                  // ride
}

// Keys that pick a gesture: 1-9, 0, then - = [ ]
export const GESTURE_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "-", "=", "[", "]"];

export const shortName = (g) => (NAMES[g] || "?").replace("straight", "str").replace("uppercut", "upc").replace("block", "blk").replace("_", " ");

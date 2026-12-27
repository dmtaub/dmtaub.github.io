// How the timeline shows the 14 gestures: a lane each, colours, keys, short names.

import { GESTURE_COUNT, isBlock, isStep, isStrike, nameOf } from "./core.js";

export const LANES = GESTURE_COUNT;

const COLORS = {
  left: "#38d6f0",
  right: "#f048c8",
  block: "#f2d23c",
  step: "#5ee07a",
  duck: "#ff9a3c",
};

export function colorOf(g) {
  if (isStrike(g)) return g % 2 === 0 ? COLORS.left : COLORS.right;
  if (isBlock(g)) return COLORS.block;
  return isStep(g) ? COLORS.step : COLORS.duck;
}

// Keys that pick a gesture: 1-9, 0, then - = [ ]
export const GESTURE_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "-", "=", "[", "]"];

export const shortName = (g) => nameOf(g).replace("straight", "str").replace("uppercut", "upc").replace("block", "blk").replace("_", " ");

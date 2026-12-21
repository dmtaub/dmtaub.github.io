// Touch controls for every local player on one screen (index.html; station-wide rules in
// orca/docs/TOUCH_INPUT.md). Each player gets game_station's DOM joystick (lib/domJoystick.js)
// and taps for Accept. Two players divide the window along the same line as the split view
// (the game publishes it as `touch_layout()`), so as they move around each other their touch
// zones turn with them; a finger that lands near where a player's stick last was still goes to
// that player, even if the line has since moved past it. One player: the whole window is their
// stick's. A quick tap that barely moves, anywhere, is that player's Accept (advance dialogue,
// else interact with what they overlap); a drag only steers.
//
// The routing below is pure (window size, layout and last spots in; a player out) so tests can
// check it without a browser.

// A finger this close to where a player's stick last was (CSS px) stays theirs.
export const KEEP = 96;
// A touch is a tap, not a steer, if released within TAP_MS and moved under TAP_SLOP (CSS px).
export const TAP_MS = 250;
export const TAP_SLOP = 14;

// Is this press (`down`, `up`: `{x, y, t}`) a tap?
export function isTap(down, up) {
  return up.t - down.t <= TAP_MS && Math.hypot(up.x - down.x, up.y - down.y) <= TAP_SLOP;
}

// Which side of the dividing line (through the centre, normal `nx, ny` toward player 2,
// window pixels, y down) a point is on: 0 or 1.
export function sideOf(x, y, w, h, nx, ny) {
  return (x - w / 2) * nx + (y - h / 2) * ny < 0 ? 0 : 1;
}

// The player a new finger at (x, y) belongs to. `last[i]` is where player i's stick last was
// (or null).
export function pickPlayer(x, y, { w, h, players, nx, ny, last = [] }) {
  if (players < 2) return 0;
  let best = -1, bestD = KEEP;
  last.forEach((p, i) => {
    if (!p) return;
    const d = Math.hypot(x - p.x, y - p.y);
    if (d <= bestD) { best = i; bestD = d; }
  });
  return best >= 0 ? best : sideOf(x, y, w, h, nx, ny);
}

// Wire the controls into `layer` and feed them to `game` every frame. `DomJoystick` is
// lib/domJoystick.js's class.
export function setUpTouch(game, layer, DomJoystick) {
  const call = (f, ...a) => { try { return game[f](...a); } catch { return undefined; } };
  const sticks = [], last = [null, null];
  for (let i = 0; i < 2; i++) sticks.push(new DomJoystick(layer));
  call("set_touch_on", true); // hints say "tap", not a key
  const layout = () => {
    const l = call("touch_layout") || [1, 1, 0];
    return { w: innerWidth, h: innerHeight, players: l[0] || 1, nx: l[1] ?? 1, ny: l[2] ?? 0, last };
  };
  // Fingers down now: pointerId -> { x, y, t, player }.
  const presses = new Map();
  layer.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") return;
    // A finger on a shown stick steers it, whoever's side it is on now.
    const on = sticks.findIndex((s) => s.isActive() && Math.hypot(e.clientX - s.center.x, e.clientY - s.center.y) <= s.options.baseRadius);
    const player = on >= 0 ? on : pickPlayer(e.clientX, e.clientY, layout());
    presses.set(e.pointerId, { x: e.clientX, y: e.clientY, t: e.timeStamp, player });
    if (sticks[player].down(e) && on < 0) last[player] = { ...sticks[player].center };
  });
  layer.addEventListener("pointermove", (e) => sticks.forEach((s) => s.move(e)));
  layer.addEventListener("pointercancel", (e) => { presses.delete(e.pointerId); sticks.forEach((s) => s.up(e)); });
  layer.addEventListener("pointerup", (e) => {
    sticks.forEach((s) => s.up(e));
    const p = presses.get(e.pointerId);
    presses.delete(e.pointerId);
    if (p && isTap(p, { x: e.clientX, y: e.clientY, t: e.timeStamp })) call("touch_accept", p.player);
  });

  let colors = [];
  const frame = () => {
    const l = layout();
    sticks.forEach((s, i) => {
      // A stick's ring in its player's colour, so two thumbs can tell theirs apart.
      if (s.base && colors.length && l.players > 1) s.base.style.borderColor = colors[i % colors.length];
      // The stick's y grows down the screen; the game's grows up.
      if (i < l.players) call("touch_stick", i, s.vector.x, -s.vector.y);
      else if (s.isActive()) s.setEnabled(false);
    });
    if (!colors.length) colors = call("touch_colors") || [];
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  return { sticks, last, playerAt: (x, y) => pickPlayer(x, y, layout()) };
}

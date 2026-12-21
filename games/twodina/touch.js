// Touch controls for every local player on one screen (index.html; station-wide rules in
// orca/docs/TOUCH_INPUT.md). Each player gets game_station's DOM joystick (lib/domJoystick.js)
// and an Accept button. Two players divide the window along the same line as the split view
// (the game publishes it as `touch_layout()`), so as they move around each other their touch
// zones turn with them; a finger that lands near where a player's stick last was still goes to
// that player, even if the line has since moved past it. One player: the whole window is their
// stick's, and the button is Accept.
//
// The routing below is pure (window size, layout and last spots in; a player out) so tests can
// check it without a browser.

// A finger this close to where a player's stick last was (CSS px) stays theirs.
export const KEEP = 96;
// Accept button: radius and margin from the window's edge, CSS px (22 is the floor).
export const BUTTON_RADIUS = 34;
export const BUTTON_MARGIN = 28;
// Under the players' status strips when a button sits at the top.
const TOP_CLEAR = 64;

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

// Centre of a player's Accept button: the bottom corner deepest in their side (the top one, under
// the status strips, when their side is clearly the top). One player: bottom right.
export function buttonSpot(player, { w, h, players, nx, ny }) {
  const inset = BUTTON_MARGIN + BUTTON_RADIUS;
  // Direction from the centre into this player's side.
  const [sx, sy] = players < 2 ? [1, 1] : player === 0 ? [-nx, -ny] : [nx, ny];
  return {
    x: sx > -0.3 ? w - inset : inset,
    y: sy < -0.3 ? TOP_CLEAR + inset : h - inset,
  };
}

// Wire the controls into `layer` and feed them to `game` every frame. `DomJoystick` is
// lib/domJoystick.js's class.
export function setUpTouch(game, layer, DomJoystick) {
  const call = (f, ...a) => { try { return game[f](...a); } catch { return undefined; } };
  const sticks = [], buttons = [], last = [null, null];
  for (let i = 0; i < 2; i++) {
    sticks.push(new DomJoystick(layer));
    const b = document.createElement("div");
    b.className = "accept";
    b.textContent = "A";
    b.dataset.player = String(i);
    b.hidden = true;
    b.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      b.classList.add("down");
      call("touch_accept", i);
    });
    for (const t of ["pointerup", "pointercancel", "pointerleave"]) b.addEventListener(t, () => b.classList.remove("down"));
    layer.appendChild(b);
    buttons.push(b);
  }
  const layout = () => {
    const l = call("touch_layout") || [1, 1, 0];
    return { w: innerWidth, h: innerHeight, players: l[0] || 1, nx: l[1] ?? 1, ny: l[2] ?? 0, last };
  };
  layer.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") return;
    const l = layout();
    // A finger on a shown stick steers it, whoever's side it is on now.
    const on = sticks.find((s) => s.isActive() && Math.hypot(e.clientX - s.center.x, e.clientY - s.center.y) <= s.options.baseRadius);
    if (on) { on.down(e); return; }
    const i = pickPlayer(e.clientX, e.clientY, l);
    if (sticks[i].down(e)) last[i] = { ...sticks[i].center };
  });
  layer.addEventListener("pointermove", (e) => sticks.forEach((s) => s.move(e)));
  for (const t of ["pointerup", "pointercancel"]) layer.addEventListener(t, (e) => sticks.forEach((s) => s.up(e)));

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
    buttons.forEach((b, i) => {
      b.hidden = i >= l.players;
      if (b.hidden) return;
      const p = buttonSpot(i, l);
      b.style.transform = `translate(${p.x - BUTTON_RADIUS}px, ${p.y - BUTTON_RADIUS}px)`;
    });
    if (!colors.length) {
      colors = call("touch_colors") || [];
      buttons.forEach((b, i) => colors.length && b.style.setProperty("--player", colors[i % colors.length]));
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  return { sticks, buttons, last };
}

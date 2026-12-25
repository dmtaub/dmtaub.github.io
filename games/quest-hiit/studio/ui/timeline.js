// Edit: the canvas lane timeline. 14 gesture lanes over ticks, section bands,
// bar/beat grid, snap, zoom/scroll, select/add/move/delete. Every manual change
// becomes an Edit in project.edits[difficulty] (store.edit), never a direct
// change to generated events — those are rebuilt from the project each time.

import { tempoOf, sectionsOf, endTickOf, ppqOf } from "./core.js";
import { LANES, NAMES, colorOf, isHeld, defaultSound, GESTURE_KEYS, shortName } from "./gestures_ui.js";

const GUTTER = 84;
const RULER = 36;
const SECTION_COLORS = { warmup: "#2d4a6b", work: "#5a2d4f", rest: "#2d5a45", cooldown: "#3d3d6b" };

export function createTimeline(store, canvas, hooks = {}) {
  const ctx = canvas.getContext("2d");
  const t = {
    pxPerBeat: 36,
    scroll: 0,          // ticks at the left edge
    snap: 4,            // divisions per beat (1/4 note = 1, 1/8 = 2, 1/16 = 4)
    sel: null,          // {tick, gesture}
    playSec: null,
    gameSec: null,
    loop: null,         // {start, end} ticks
    follow: true,
    hover: null,
  };
  let drag = null;
  let dpr = 1;
  let W = 0, H = 0;

  const ppq = () => ppqOf(store.build?.arrangement, store.project);
  const pxt = () => t.pxPerBeat / ppq();
  const laneH = () => Math.max(14, (H - RULER) / LANES);
  const xOf = (tick) => GUTTER + (tick - t.scroll) * pxt();
  const tickOf = (x) => t.scroll + (x - GUTTER) / pxt();
  const laneOf = (y) => Math.floor((y - RULER) / laneH());
  const yOf = (lane) => RULER + lane * laneH();
  const snapTicks = () => ppq() / t.snap;
  const snapTick = (tick) => Math.max(0, Math.round(tick / snapTicks()) * snapTicks());
  const events = () => (store.build?.gestures?.[store.diff]) || [];
  const tempo = () => tempoOf(store.build?.arrangement);
  const sections = () => sectionsOf(store.build?.arrangement, store.project);
  const endTick = () => endTickOf(store.build?.arrangement, store.project);

  function resize() {
    const r = canvas.parentElement.getBoundingClientRect();
    dpr = window.devicePixelRatio || 1;
    W = Math.max(200, r.width);
    H = Math.max(160, r.height);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = W + "px";
    canvas.style.height = H + "px";
    draw();
  }

  let queued = false;
  function draw() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; paint(); });
  }

  function paint() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#11131a";
    ctx.fillRect(0, 0, W, H);
    if (!store.project) return;
    const P = ppq(), lh = laneH();
    const t0 = Math.max(0, tickOf(GUTTER)), t1 = tickOf(W);
    const end = endTick();

    // section bands
    sections().forEach((s, i) => {
      const x0 = Math.max(GUTTER, xOf(s.start)), x1 = Math.min(W, xOf(s.end));
      if (x1 <= GUTTER || x0 >= W) return;
      ctx.fillStyle = SECTION_COLORS[s.kind] || "#333";
      ctx.globalAlpha = i === store.section ? 1 : 0.7;
      ctx.fillRect(x0, 0, x1 - x0, 14);
      ctx.globalAlpha = 0.07;
      ctx.fillRect(x0, RULER, x1 - x0, H - RULER);
      ctx.globalAlpha = 1;
      ctx.fillStyle = "#dfe3ee";
      ctx.font = "10px system-ui, sans-serif";
      const bpm = store.project.sections[i]?.bpm;
      ctx.fillText(`${i + 1}. ${s.kind}${bpm !== undefined ? "  " + (Array.isArray(bpm) ? bpm.join("→") : bpm) : ""}`, x0 + 4, 11);
    });

    // past the end
    if (xOf(end) < W) {
      ctx.fillStyle = "#0a0b10";
      ctx.fillRect(Math.max(GUTTER, xOf(end)), RULER, W, H);
    }

    // lane stripes
    for (let l = 0; l < LANES; l++) {
      if (l % 2) { ctx.fillStyle = "rgba(255,255,255,0.025)"; ctx.fillRect(GUTTER, yOf(l), W, lh); }
    }
    for (const b of [6, 10, 13]) {
      ctx.fillStyle = "#2a2f40";
      ctx.fillRect(GUTTER, yOf(b), W, 1);
    }

    // grid
    const bar = P * 4;
    const sub = snapTicks();
    const subPx = sub * pxt();
    ctx.font = "10px system-ui, sans-serif";
    for (let k = Math.floor(t0 / sub) * sub; k <= t1; k += sub) {
      const x = Math.round(xOf(k)) + 0.5;
      const isBar = k % bar === 0, isBeat = k % P === 0;
      if (!isBeat && subPx < 6) continue;
      if (!isBar && isBeat && t.pxPerBeat < 5) continue;
      ctx.strokeStyle = isBar ? "#3a4157" : isBeat ? "#262b3a" : "#1b1f2b";
      ctx.beginPath(); ctx.moveTo(x, isBar ? 14 : RULER); ctx.lineTo(x, H); ctx.stroke();
      if (isBar) {
        const n = k / bar;
        if (t.pxPerBeat * 4 > 24 || n % 4 === 0) { ctx.fillStyle = "#8b93ab"; ctx.fillText(String(n + 1), x + 3, 28); }
      }
    }

    // loop range
    if (t.loop) {
      const x0 = xOf(t.loop.start), x1 = xOf(t.loop.end);
      ctx.fillStyle = "rgba(143,208,245,0.12)";
      ctx.fillRect(x0, 14, x1 - x0, H);
      ctx.fillStyle = "#8fd0f5";
      ctx.fillRect(x0, 14, x1 - x0, 3);
    }

    // events
    const evs = events();
    const r = Math.min(lh * 0.36, 8);
    for (const e of evs) {
      if (e.tick + (e.dur || 0) < t0 - P || e.tick > t1 + P) continue;
      const lane = e.gesture;
      if (lane < 0 || lane >= LANES) continue;
      const x = xOf(e.tick), cy = yOf(lane) + lh / 2;
      const acc = (e.vel || 0) >= 100;
      const col = colorOf(lane);
      ctx.fillStyle = col;
      ctx.strokeStyle = col;
      if (isHeld(lane) && e.dur > 0) {
        ctx.globalAlpha = 0.35;
        ctx.fillRect(x, cy - r * 0.6, Math.max(2, e.dur * pxt()), r * 1.2);
        ctx.globalAlpha = 1;
      }
      const rr = acc ? r * 1.25 : r * 0.9;
      ctx.beginPath();
      if (lane <= 5) ctx.arc(x, cy, rr, 0, Math.PI * 2);
      else { ctx.moveTo(x, cy - rr); ctx.lineTo(x + rr, cy); ctx.lineTo(x, cy + rr); ctx.lineTo(x - rr, cy); ctx.closePath(); }
      ctx.fill();
      if (acc) { ctx.strokeStyle = "#fff"; ctx.lineWidth = 1.5; ctx.stroke(); }
      if (e.locked) {
        ctx.setLineDash([2, 2]);
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x - rr - 3, cy - rr - 3, rr * 2 + 6, rr * 2 + 6);
        ctx.setLineDash([]);
      }
      if (t.sel && t.sel.tick === e.tick && t.sel.gesture === e.gesture) {
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(x, cy, rr + 5, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.lineWidth = 1;
    }

    // drag ghost
    if (drag && drag.moved && drag.kind === "event") {
      ctx.globalAlpha = 0.5;
      ctx.fillStyle = colorOf(drag.toLane);
      ctx.beginPath(); ctx.arc(xOf(drag.toTick), yOf(drag.toLane) + lh / 2, r, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
    }

    // hover add hint
    if (t.hover && !drag) {
      ctx.strokeStyle = colorOf(t.hover.lane);
      ctx.globalAlpha = 0.5;
      ctx.beginPath(); ctx.arc(xOf(t.hover.tick), yOf(t.hover.lane) + lh / 2, r, 0, Math.PI * 2); ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // playheads
    const ph = (sec, col) => {
      if (sec === null || sec === undefined) return;
      const x = xOf(tempo().secToTick(sec));
      if (x < GUTTER || x > W) return;
      ctx.fillStyle = col;
      ctx.fillRect(Math.round(x), 14, 2, H);
    };
    ph(t.gameSec, "#5ee07a");
    ph(t.playSec, "#ffffff");

    // gutter
    ctx.fillStyle = "#171a24";
    ctx.fillRect(0, 0, GUTTER, H);
    ctx.font = "11px system-ui, sans-serif";
    for (let l = 0; l < LANES; l++) {
      ctx.fillStyle = colorOf(l);
      ctx.fillRect(0, yOf(l) + 2, 3, lh - 4);
      ctx.fillStyle = "#c9cfdf";
      ctx.fillText(`${GESTURE_KEYS[l]}  ${shortName(l)}`, 8, yOf(l) + lh / 2 + 4);
    }
    ctx.fillStyle = "#8b93ab";
    ctx.fillText(store.diff.toUpperCase(), 8, 28);
  }

  // --------------------------------------------------------- hit testing
  function hit(x, y) {
    const lane = laneOf(y);
    if (lane < 0 || lane >= LANES) return null;
    const r = Math.max(6, Math.min(laneH() * 0.4, 10));
    let best = null, bd = Infinity;
    for (const e of events()) {
      if (e.gesture !== lane) continue;
      const d = Math.abs(xOf(e.tick) - x);
      if (d <= r && d < bd) { best = e; bd = d; }
    }
    return best;
  }

  const findSel = () => t.sel && events().find((e) => e.tick === t.sel.tick && e.gesture === t.sel.gesture);

  function select(e) {
    t.sel = e ? { tick: e.tick, gesture: e.gesture } : null;
    hooks.onSelect && hooks.onSelect(findSel());
    draw();
  }

  // ------------------------------------------------------------- editing
  const api = {
    addAt(tick, gesture, opts = {}) {
      tick = snapTick(tick);
      if (events().some((e) => e.tick === tick && e.gesture === gesture)) return;
      const edit = { op: "add", tick, gesture };
      if (opts.accent) edit.accent = true;
      // sound + hold length: core fills them in (gestures.js defaultSound / defaultLength)
      if (store.core.isFake) Object.assign(edit, { sound: defaultSound(gesture), dur: isHeld(gesture) ? ppq() : 0 });
      store.edit(edit, "add " + NAMES[gesture]);
      t.sel = { tick, gesture };
    },
    remove(e = findSel()) {
      if (!e) return;
      store.edit({ op: "remove", tick: e.tick, gesture: e.gesture }, "remove");
      t.sel = null;
    },
    move(e, toTick, toGesture) {
      if (!e) return;
      toTick = Math.max(0, Math.round(toTick));
      const tg = toGesture ?? e.gesture;
      if (events().some((x) => x !== e && x.tick === toTick && x.gesture === tg)) return;
      if (toTick !== e.tick) {
        const edit = { op: "move", tick: e.tick, gesture: e.gesture, to_tick: toTick };
        if (tg !== e.gesture) edit.to_gesture = tg;
        store.edit(edit, "move");
      } else if (tg !== e.gesture) {
        store.edit({ op: "change", tick: e.tick, gesture: e.gesture, to_gesture: tg }, "change gesture");
      } else return;
      t.sel = { tick: toTick, gesture: tg };
    },
    toggleAccent(e = findSel()) {
      if (!e) return;
      store.edit({ op: "change", tick: e.tick, gesture: e.gesture, accent: !((e.vel || 0) >= 100) }, "accent");
    },
    selected: findSel,
    select,
  };

  // --------------------------------------------------------------- mouse
  const pos = (ev) => { const b = canvas.getBoundingClientRect(); return { x: ev.clientX - b.left, y: ev.clientY - b.top }; };

  canvas.addEventListener("pointerdown", (ev) => {
    canvas.focus();
    const { x, y } = pos(ev);
    if (x < GUTTER) return;
    canvas.setPointerCapture(ev.pointerId);
    if (y < RULER) {
      const tick = Math.max(0, tickOf(x));
      if (y < 14) {
        const i = sections().findIndex((s) => tick >= s.start && tick < s.end);
        if (i >= 0) store.setSection(i);
      }
      drag = { kind: ev.shiftKey ? "loop" : "seek", start: snapTick(tick) };
      if (!ev.shiftKey) hooks.onSeek && hooks.onSeek(tempo().tickToSec(tick));
      return;
    }
    const e = hit(x, y);
    if (e) {
      select(e);
      drag = { kind: "event", ev: e, x0: x, y0: y, toTick: e.tick, toLane: e.gesture, moved: false };
    } else {
      const lane = laneOf(y);
      if (lane >= 0 && lane < LANES) {
        api.addAt(tickOf(x), lane);
        select(t.sel);
      }
    }
  });

  canvas.addEventListener("pointermove", (ev) => {
    const { x, y } = pos(ev);
    if (!drag) {
      const lane = laneOf(y);
      t.hover = x > GUTTER && y > RULER && lane < LANES && !hit(x, y) ? { tick: snapTick(tickOf(x)), lane } : null;
      draw();
      return;
    }
    if (drag.kind === "event") {
      if (!drag.moved && Math.hypot(x - drag.x0, y - drag.y0) < 4) return;
      drag.moved = true;
      drag.toTick = snapTick(drag.ev.tick + (x - drag.x0) / pxt());
      drag.toLane = Math.max(0, Math.min(LANES - 1, laneOf(y)));
    } else if (drag.kind === "loop") {
      const cur = snapTick(tickOf(x));
      t.loop = cur === drag.start ? null : { start: Math.min(drag.start, cur), end: Math.max(drag.start, cur) };
      hooks.onLoop && hooks.onLoop(t.loop);
    } else if (drag.kind === "seek") {
      hooks.onSeek && hooks.onSeek(tempo().tickToSec(Math.max(0, tickOf(x))));
    }
    draw();
  });

  const endDrag = () => {
    if (drag && drag.kind === "event" && drag.moved) api.move(drag.ev, drag.toTick, drag.toLane);
    drag = null;
    draw();
  };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", () => { drag = null; draw(); });
  canvas.addEventListener("pointerleave", () => { t.hover = null; draw(); });

  canvas.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const { x } = pos(ev);
    if (ev.ctrlKey || ev.metaKey) {
      const at = tickOf(x);
      zoom(ev.deltaY < 0 ? 1.15 : 1 / 1.15, at, x);
    } else {
      const d = Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY;
      scrollBy(d / pxt());
    }
  }, { passive: false });

  function zoom(f, atTick, atX) {
    t.pxPerBeat = Math.max(2, Math.min(400, t.pxPerBeat * f));
    if (atTick !== undefined) t.scroll = Math.max(0, atTick - (atX - GUTTER) / pxt());
    hooks.onView && hooks.onView();
    draw();
  }
  function scrollBy(dt) {
    t.scroll = Math.max(0, Math.min(endTick(), t.scroll + dt));
    t.follow = false;
    draw();
  }

  // ---------------------------------------------------------------- keys
  function onKey(ev) {
    const e = findSel();
    const k = ev.key;
    if (k === "Delete" || k === "Backspace") { if (e) { api.remove(e); ev.preventDefault(); } return true; }
    if (k === "a" || k === "A") { if (e) api.toggleAccent(e); return true; }
    if (k === "Escape") { select(null); return true; }
    if (k === "ArrowLeft" || k === "ArrowRight") {
      if (e) api.move(e, e.tick + (k === "ArrowLeft" ? -1 : 1) * snapTicks());
      else scrollBy((k === "ArrowLeft" ? -4 : 4) * ppq());
      ev.preventDefault();
      return true;
    }
    if ((k === "ArrowUp" || k === "ArrowDown") && e) {
      const g = Math.max(0, Math.min(LANES - 1, e.gesture + (k === "ArrowUp" ? -1 : 1)));
      api.move(e, e.tick, g);
      ev.preventDefault();
      return true;
    }
    const gi = GESTURE_KEYS.indexOf(k);
    if (gi >= 0 && e) { api.move(e, e.tick, gi); return true; }
    if (k === "+" || k === "=") { zoom(1.25); return true; }
    if (k === "_" || k === "-") { zoom(0.8); return true; }
    if (k === "Home") { t.scroll = 0; draw(); return true; }
    return false;
  }

  // -------------------------------------------------------------- public
  Object.assign(api, {
    state: t,
    draw,
    resize,
    onKey,
    zoom,
    setSnap(n) { t.snap = n; draw(); },
    setPlayhead(sec) {
      t.playSec = sec;
      if (sec !== null && t.follow && store.build) {
        const x = xOf(tempo().secToTick(sec));
        if (x > W - 40 || x < GUTTER) t.scroll = Math.max(0, tempo().secToTick(sec) - ppq() * 2);
      }
      draw();
    },
    setGameTime(sec) { t.gameSec = sec; draw(); },
    setLoop(l) { t.loop = l; draw(); },
    reveal(tick) { t.scroll = Math.max(0, tick - ppq()); draw(); },
    // Test/automation hooks: canvas coordinates for a tick+lane.
    coords(tick, lane) { return { x: xOf(tick), y: yOf(lane) + laneH() / 2 }; },
    snapTicks,
    fit() {
      const end = endTick();
      if (end > 0) t.pxPerBeat = Math.max(2, (W - GUTTER - 10) / (end / ppq()));
      t.scroll = 0;
      draw();
    },
  });

  store.on("build", () => {
    if (t.sel && !findSel()) t.sel = null;
    hooks.onSelect && hooks.onSelect(findSel());
    draw();
  });
  store.on("diff", draw);
  store.on("section", (i) => {
    const s = sections()[i];
    if (s && (xOf(s.start) < GUTTER || xOf(s.start) > W - 40)) api.reveal(s.start);
    draw();
  });
  new ResizeObserver(resize).observe(canvas.parentElement);
  return api;
}

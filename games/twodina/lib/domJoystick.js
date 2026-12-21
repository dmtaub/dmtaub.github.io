// domJoystick.js — DOM counterpart of the Phaser-only VirtualJoystick.js (e.g. for three.js pages), with the same
// gesture rules (orca/docs/TOUCH_INPUT.md): a touch in the zone spawns the stick under the finger, dragging steers,
// release recentres the thumb but keeps the stick, a tap on an existing stick dismisses it. Past the dead zone the
// vector spans a full 0..1. No listeners of its own: the page passes pointer events to down/move/up, which return true
// when the stick took the event, so the page's own gestures skip that finger.

// CSS pixels (22 px thumb radius = a 44 px target, the floor in TOUCH_INPUT.md)
const DEFAULTS = {
  baseRadius: 48,
  thumbRadius: 22,
  deadzone: 0.15,
  tapThreshold: 10, // px of movement before a touch counts as a drag, not a tap
  pointerTypes: ['touch'], // a mouse is not a thumb
  zone: null // (clientX, clientY) => whether a touch there may spawn or move the stick; null = anywhere
};

export default class DomJoystick {
  /** layer: the element the stick is drawn in (positioned; the stick is placed in its client coordinates). */
  constructor(layer, options = {}) {
    this.layer = layer;
    this.options = { ...DEFAULTS, ...options };
    this.vector = { x: 0, y: 0 }; // -1..1, y down the screen (push up = negative y)
    this.base = null;
    this.thumb = null;
    this.center = { x: 0, y: 0 };
    this.pointerId = null;
    this.downPos = null;
    this.dragging = false;
    this.createdThisGesture = false;
    this.enabled = true;
  }

  setEnabled(on) {
    this.enabled = on !== false;
    if (!this.enabled) this._destroyStick();
  }

  isActive() { return this.base !== null }

  /** pointerdown: true when the stick took this finger. */
  down(e) {
    const o = this.options;
    if (!this.enabled || !o.pointerTypes.includes(e.pointerType) || this.pointerId !== null) return false;
    if (o.zone && !o.zone(e.clientX, e.clientY)) return false;
    if (this.base && Math.hypot(e.clientX - this.center.x, e.clientY - this.center.y) <= o.baseRadius) {
      this.createdThisGesture = false; // on the stick: steer it (or, if this is a tap, dismiss it)
    } else {
      this._destroyStick();
      this._spawnStick(e.clientX, e.clientY);
    }
    this.pointerId = e.pointerId;
    this.downPos = { x: e.clientX, y: e.clientY };
    this.dragging = false;
    return true;
  }

  /** pointermove: true when it moved this stick. */
  move(e) {
    if (e.pointerId !== this.pointerId || !this.base) return false;
    const o = this.options, dx = e.clientX - this.center.x, dy = e.clientY - this.center.y;
    if (!this.dragging && Math.hypot(e.clientX - this.downPos.x, e.clientY - this.downPos.y) > o.tapThreshold) this.dragging = true;
    const dist = Math.min(Math.hypot(dx, dy), o.baseRadius), angle = Math.atan2(dy, dx);
    this._place(this.thumb, this.center.x + Math.cos(angle) * dist, this.center.y + Math.sin(angle) * dist, o.thumbRadius);
    // rescaled past the dead zone: without it the slowest possible move is `deadzone` speed
    const n = dist / o.baseRadius, m = n < o.deadzone ? 0 : (n - o.deadzone) / (1 - o.deadzone);
    this.vector.x = m && Math.cos(angle) * m; this.vector.y = m && Math.sin(angle) * m;
    return true;
  }

  /** pointerup or pointercancel: true when it was this stick's finger. */
  up(e) {
    if (e.pointerId !== this.pointerId) return false;
    const tapOnExisting = !this.dragging && !this.createdThisGesture;
    this.pointerId = null; this.downPos = null; this.dragging = false;
    if (tapOnExisting) { this._destroyStick(); return true }
    this.createdThisGesture = false;
    this.vector.x = this.vector.y = 0;
    if (this.thumb) this._place(this.thumb, this.center.x, this.center.y, this.options.thumbRadius);
    return true;
  }

  destroy() { this._destroyStick(); this.layer = null }

  _spawnStick(x, y) {
    const o = this.options, disc = (r, css, name) => {
      const d = document.createElement('div'); d.className = name;
      d.style.cssText = `position:absolute;left:0;top:0;width:${2 * r}px;height:${2 * r}px;border-radius:50%;pointer-events:none;z-index:3;box-sizing:border-box;${css}`;
      this.layer.appendChild(d);
      return d;
    };
    this.center = { x, y };
    // ring over a translucent fill, as VirtualJoystick
    this.base = disc(o.baseRadius, 'background:rgba(10,34,52,.3);border:2px solid rgba(180,232,255,.75)', 'dom-joystick-base');
    this.thumb = disc(o.thumbRadius, 'background:rgba(58,150,196,.72);border:2px solid rgba(224,248,255,.9)', 'dom-joystick-thumb');
    this._place(this.base, x, y, o.baseRadius); this._place(this.thumb, x, y, o.thumbRadius);
    this.createdThisGesture = true;
  }

  _place(el, x, y, r) {
    const b = this.layer.getBoundingClientRect();
    el.style.transform = `translate(${x - b.left - r}px, ${y - b.top - r}px)`;
  }

  _destroyStick() {
    if (this.base) { this.base.remove(); this.thumb.remove() }
    this.base = this.thumb = null;
    this.pointerId = null; this.downPos = null; this.dragging = false; this.createdThisGesture = false;
    this.vector.x = this.vector.y = 0;
  }
}

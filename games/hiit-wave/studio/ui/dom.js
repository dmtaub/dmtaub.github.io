// Tiny DOM helpers shared by every panel.

// h("div.cls#id", {attrs, on:{click}}, ...children)
export function h(tag, attrs, ...kids) {
  const m = /^([a-z0-9]+)?((?:[.#][\w-]+)*)$/i.exec(tag) || [];
  const el = document.createElement(m[1] || "div");
  for (const part of (m[2] || "").match(/[.#][\w-]+/g) || []) {
    if (part[0] === ".") el.classList.add(part.slice(1));
    else el.id = part.slice(1);
  }
  if (attrs && (typeof attrs !== "object" || attrs instanceof Node || Array.isArray(attrs))) {
    kids.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "on") for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k in el && k !== "list" && typeof v !== "string") el[k] = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  append(el, kids);
  return el;
}

function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k === null || k === undefined || k === false) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}

export function clear(el, ...kids) {
  el.replaceChildren();
  append(el, kids);
  return el;
}

export const $ = (sel, root = document) => root.querySelector(sel);

export function debounce(fn, ms) {
  let t = null;
  const d = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => { t = null; fn(...args); }, ms);
  };
  d.flush = (...args) => { clearTimeout(t); t = null; fn(...args); };
  d.cancel = () => clearTimeout(t);
  return d;
}

// <select> from [value] or [[value, label]].
export function select(options, value, onChange, attrs = {}) {
  const el = h("select", attrs, options.map((o) => {
    const [v, label] = Array.isArray(o) ? o : [o, o];
    return h("option", { value: v, selected: String(v) === String(value) }, label);
  }));
  el.addEventListener("change", () => onChange(el.value));
  return el;
}

export function numberInput(value, onChange, attrs = {}) {
  const el = h("input", { type: "number", value: value ?? "", ...attrs });
  el.addEventListener("change", () => onChange(el.value === "" ? null : Number(el.value)));
  return el;
}

// Slider with its value printed beside it; onChange on input (live).
export function slider(value, onChange, { min = 0, max = 1, step = 0.01, title } = {}) {
  const out = h("output", fmt(value));
  const el = h("input", { type: "range", min, max, step, value: value ?? min, title });
  el.addEventListener("input", () => { out.textContent = fmt(Number(el.value)); onChange(Number(el.value)); });
  return h("span.slider", el, out);
}

const fmt = (v) => (v === null || v === undefined ? "-" : Number(v).toFixed(2).replace(/\.?0+$/, "") || "0");

export function field(label, control, hint) {
  return h("label.field", h("span.lbl", label), control, hint ? h("span.hint", hint) : null);
}

let statusTimer = null;
export function status(msg, kind = "info") {
  const el = document.getElementById("status");
  if (!el) return;
  el.textContent = msg;
  el.className = "status " + kind;
  clearTimeout(statusTimer);
  if (kind !== "error") statusTimer = setTimeout(() => { el.textContent = ""; }, 6000);
}

export function download(name, bytes, type = "application/octet-stream") {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = h("a", { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// Re-render a form panel without yanking focus out of the field being typed
// in: while focus is inside, mark stale and render once it leaves.
export function liveRender(el, render) {
  let stale = false;
  el.addEventListener("focusout", () => setTimeout(() => {
    if (stale && !el.contains(document.activeElement)) { stale = false; render(); }
  }));
  return (force) => {
    if (force || !el.contains(document.activeElement)) { stale = false; render(); } else stale = true;
  };
}

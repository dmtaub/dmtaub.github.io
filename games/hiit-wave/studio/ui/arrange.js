// Arrange: the section list (kind, bars, bpm or ramp, intensity; drag to
// reorder, add / duplicate / remove) and, for the selected section, its
// backing (generated parts + stacked loops) and gesture source.

import { GENERATED_PARTS, LOOP_ROLES, SECTION_KINDS, loopIndex, newSection } from "./core.js";
import { h, clear, select, numberInput, field, liveRender } from "./dom.js";

export function parseBpm(text) {
  const parts = String(text).split(/\s*(?:→|->|-|,|\.\.)\s*/).map(Number).filter((n) => n > 0);
  if (!parts.length) return null;
  return parts.length === 1 || parts[0] === parts[1] ? parts[0] : [parts[0], parts[1]];
}
const bpmText = (b) => (Array.isArray(b) ? `${b[0]}-${b[b.length - 1]}` : String(b ?? ""));

export function createArrange(store, el, hooks = {}) {
  let dragFrom = null;

  const ar = {
    add(after = store.section) {
      const prev = store.project.sections[after];
      store.change((p) => {
        const s = newSection({ bpm: Array.isArray(prev?.bpm) ? prev.bpm[1] : prev?.bpm ?? 120 });
        p.sections.splice(after + 1, 0, s);
      }, { label: "add section", structural: true, immediate: true });
      store.setSection(after + 1);
    },
    duplicate(i = store.section) {
      store.change((p) => { p.sections.splice(i + 1, 0, structuredClone(p.sections[i])); }, { label: "duplicate section", structural: true, immediate: true });
      store.setSection(i + 1);
    },
    remove(i = store.section) {
      if (store.project.sections.length <= 1) return;
      store.change((p) => { p.sections.splice(i, 1); }, { label: "remove section", structural: true, immediate: true });
      store.setSection(Math.min(i, store.project.sections.length - 1));
    },
    move(from, to) {
      if (from === to) return;
      store.change((p) => { const [s] = p.sections.splice(from, 1); p.sections.splice(to, 0, s); }, { label: "reorder sections", structural: true, immediate: true });
      store.setSection(to);
    },
    stackLoop(entry, i = store.section) {
      store.change((p) => {
        p.sections[i].backing.loops.push({ file: entry.file, track: entry.track ?? 0, role: entry.role || "other", transpose: 0, gain: 1 });
      }, { label: "stack loop", structural: true });
      store.setSection(i);
    },
    render,
  };

  const setSec = (i, fn, key) => store.change((p) => fn(p.sections[i]), { label: "section", key: key ? `sec${i}.${key}` : undefined });

  function sectionRow(s, i) {
    const row = h(`div.sec.kind-${s.kind}` + (i === store.section ? ".cur" : ""), {
      draggable: true, dataset: { index: i },
      on: {
        click: (ev) => { if (!["INPUT", "SELECT", "BUTTON"].includes(ev.target.tagName)) store.setSection(i); },
        focusin: () => { if (store.section !== i) { store.section = i; store.emit("section", i); } },
        dragstart: (ev) => { dragFrom = i; ev.dataTransfer.effectAllowed = "move"; ev.dataTransfer.setData("text/x-section", String(i)); },
        dragover: (ev) => { if (dragFrom !== null) { ev.preventDefault(); row.classList.add("dragover"); } },
        dragleave: () => row.classList.remove("dragover"),
        drop: (ev) => { ev.preventDefault(); ev.stopPropagation(); row.classList.remove("dragover"); if (dragFrom !== null) ar.move(dragFrom, i); dragFrom = null; },
        dragend: () => { dragFrom = null; },
      },
    },
    h("span.grip", { title: "Drag to reorder" }, "⋮⋮"),
    h("span.muted", String(i + 1)),
    select(SECTION_KINDS, s.kind, (v) => setSec(i, (x) => { x.kind = v; })),
    numberInput(s.bars, (v) => v >= 1 && setSec(i, (x) => { x.bars = Math.round(v); }), { min: 1, max: 512, title: "bars" }),
    h("input", { type: "text", value: bpmText(s.bpm), title: "bpm, or start-end for a ramp", on: { change: (ev) => { const b = parseBpm(ev.target.value); if (b) setSec(i, (x) => { x.bpm = b; }); else ev.target.value = bpmText(s.bpm); } } }),
    numberInput(s.intensity ?? 0.5, (v) => v !== null && setSec(i, (x) => { x.intensity = Math.max(0, Math.min(1, v)); }), { min: 0, max: 1, step: 0.05, title: "intensity 0..1" }),
    h("span.acts", h("button", { title: "Duplicate", on: { click: () => ar.duplicate(i) } }, "⧉"), h("button.danger", { title: "Remove", on: { click: () => ar.remove(i) } }, "✕")));
    return row;
  }

  function detail(i) {
    const s = store.project.sections[i];
    if (!s) return null;
    const loops = s.backing.loops;
    const shelf = store.project.loop_shelf || [];
    const files = [...new Set([...shelf.map((l) => l.file), ...store.doc.loops.keys(), ...loops.map((l) => l.file)])];
    const srcOpts = [["generated", "generated (grid)"], ["drums", "generated drums"], ...loops.map((l, j) => [`loop:${j}`, `loop ${j}: ${l.file.replace(/^loops\//, "")}`])];
    if (store.project.song?.file || s.gesture_source === "song") srcOpts.push(["song", "song (imported drums)"]);
    const setLoop = (j, fn) => setSec(i, (x) => fn(x.backing.loops[j]));
    return h("div",
      h("h3", `Section ${i + 1} · ${s.kind}`),
      field("generated", h("span.checks", GENERATED_PARTS.map((part) => h("label",
        h("input", { type: "checkbox", checked: s.backing.generated.includes(part), on: { change: (ev) => setSec(i, (x) => {
          x.backing.generated = ev.target.checked ? [...new Set([...x.backing.generated, part])] : x.backing.generated.filter((g) => g !== part);
        }) } }), " " + part)))),
      field("gestures from", select(srcOpts, s.gesture_source, (v) => setSec(i, (x) => { x.gesture_source = v; }), { id: "gesture-source" })),
      h("div.row", h("span.lbl.muted", "loops"), h("span.spacer"),
        files.length ? select([["", "+ stack a loop…"], ...files.map((f) => [f, f.replace(/^loops\//, "")])], "", (v) => {
          if (v) ar.stackLoop(shelf.find((l) => l.file === v) || { file: v, role: "other" }, i);
        }) : h("span.muted", "import a loop first")),
      h("div.list.loopstack", loops.length ? [
        h("div.item.sub", h("span", "file"), h("span", "role"), h("span", "track"), h("span", "transp"), h("span", "gain"), h("span", "")),
        ...loops.map((l, j) => h("div.item",
          h("span.name", { title: l.file }, l.file.replace(/^loops\//, "") + (store.doc.loops.has(l.file) ? "" : " (missing)")),
          select(LOOP_ROLES, l.role || "other", (v) => setLoop(j, (x) => { x.role = v; })),
          numberInput(l.track ?? 0, (v) => setLoop(j, (x) => { x.track = Math.max(0, Math.round(v || 0)); }), { min: 0, title: "MIDI track index in the file" }),
          numberInput(l.transpose ?? 0, (v) => setLoop(j, (x) => { x.transpose = Math.round(v || 0); }), { min: -24, max: 24, title: "semitones" }),
          numberInput(l.gain ?? 1, (v) => setLoop(j, (x) => { x.gain = Math.max(0, v ?? 1); }), { min: 0, max: 2, step: 0.1 }),
          h("button.danger", { title: "Remove from this section", on: { click: () => store.change((p) => {
            const sec = p.sections[i];
            sec.backing.loops.splice(j, 1);
            const from = loopIndex(sec.gesture_source);
            if (from !== null && from >= j) sec.gesture_source = from === j ? "generated" : `loop:${from - 1}`;
          }, { label: "unstack loop", structural: true }) } }, "✕")))] : h("div.empty", "no loops in this section")),
      h("div.muted", { style: { fontSize: "11px", marginTop: "6px" } }, "Edits are pinned to ticks: reordering or resizing sections doesn't carry hand edits along."));
  }

  function render() {
    const p = store.project;
    if (!p) return clear(el, h("div.empty", "No project open."));
    const bars = p.sections.reduce((n, s) => n + s.bars, 0);
    clear(el,
      h("div.row", h("button.primary#btn-add-section", { on: { click: () => ar.add() } }, "+ Section"), h("span.muted", `${p.sections.length} sections · ${bars} bars`)),
      h("div.sections",
        h("div.sec.hdr", h("span"), h("span", "#"), h("span", "kind"), h("span", "bars"), h("span", "bpm"), h("span", "int."), h("span")),
        p.sections.map(sectionRow)),
      detail(store.section));
  }

  const live = liveRender(el, render);
  store.on("project", (r) => live(r.structural));
  store.on("section", render);
  store.on("open", render);
  render();
  return ar;
}

// Tune: WorkoutParams (seed, lead-in, curve, per-difficulty scales/gaps/allowed
// groups, default SectionParams) and per-section overrides. Forms show the
// effective value (core defaults merged); changing a field writes only that
// override. Below: stats per difficulty and every problem (validation, build,
// arrangement warnings, ergonomic rules) — rule problems jump to the event.

import { h, clear, select, numberInput, field, slider, liveRender } from "./dom.js";
import {
  ACCENTS, CURVES, DIFFICULTIES, GROUP_NAMES, REST_BEHAVIORS, STYLE_NAMES, beatsPerBar, checkRules, endTickOf,
  groupOf, problemsOf, sectionParams, tempoOf, workoutParams,
} from "./core.js";

export function createTune(store, el, hooks = {}) {
  let scope = "defaults";   // "defaults" | "section"
  let diffTab = "normal";

  const tune = {
    reroll() {
      store.change((p) => { p.seed = Math.floor(Math.random() * 1e6); }, { label: "re-roll seed", immediate: true });
    },
    render,
    stats,
  };

  // The object (in the project) a SectionParams form writes into.
  const target = (p) => {
    if (scope === "section") return (p.sections[store.section].params = p.sections[store.section].params || {});
    return (p.params.defaults = p.params.defaults || {});
  };
  const own = () => (scope === "section" ? store.project.sections[store.section]?.params : store.project.params.defaults) || {};
  const effective = () => (scope === "section" ? sectionParams(store.project, store.section) : workoutParams(store.project).defaults);

  function setSP(key, value, coalesce) {
    store.change((p) => { target(p)[key] = value; }, { label: "tune " + key, key: coalesce ? `${scope}${store.section}.${key}` : undefined });
  }
  function resetSP(key) {
    store.change((p) => { delete target(p)[key]; }, { label: "reset " + key, structural: true });
  }
  function setMix(g, v) {
    store.change((p) => { const t = target(p); t.mix = { ...(t.mix || {}), [g]: v }; }, { label: "mix " + g, key: `${scope}${store.section}.mix.${g}` });
  }

  function spRow(label, key, control) {
    const over = key in own();
    return h("label.field" + (over ? ".over" : ""), h("span.lbl", label),
      h("span.row", { style: { margin: 0 } }, control, over ? h("button.reset", { title: "Back to inherited value", on: { click: (e) => { e.preventDefault(); resetSP(key); } } }, "↺") : null));
  }

  function sectionForm() {
    const e = effective();
    const mixOwn = own().mix || {};
    return h("div",
      spRow("density", "density", slider(e.density, (v) => setSP("density", v, true), { min: 0, max: 1, step: 0.01 })),
      spRow("alternation", "alternation", slider(e.alternation, (v) => setSP("alternation", v, true))),
      spRow("accent", "accent", select(ACCENTS, e.accent, (v) => setSP("accent", v))),
      spRow("rest", "rest_behavior", select(REST_BEHAVIORS, e.rest_behavior, (v) => setSP("rest_behavior", v))),
      spRow("subdivision", "subdivision", select([[1, "1 (quarters)"], [2, "2 (eighths)"], [4, "4 (16ths)"]], e.subdivision, (v) => setSP("subdivision", Number(v)))),
      spRow("stretch_bars", "main move lasts", select([[0, "by level"], [4, "4 bars"], [8, "8 bars"], [16, "16 bars"]], e.stretch_bars || 0, (v) => setSP("stretch_bars", Number(v) || null))),
      h("h3", "mix weights"),
      GROUP_NAMES.map((g) => h("label.field" + (g in mixOwn ? ".over" : ""), h("span.lbl", g),
        slider(e.mix?.[g] ?? 1, (v) => setMix(g, v), { min: 0, max: 3, step: 0.05 }))));
  }

  function difficultyForm() {
    const wp = workoutParams(store.project);
    const d = wp.difficulty[diffTab] || {};
    const set = (k, v, co) => store.change((p) => {
      p.params.difficulty = p.params.difficulty || {};
      p.params.difficulty[diffTab] = { ...(p.params.difficulty[diffTab] || {}), [k]: v };
    }, { label: `${diffTab}.${k}`, key: co ? `diff.${diffTab}.${k}` : undefined });
    const allow = d.allow || GROUP_NAMES;
    return h("div",
      h("span.seg", DIFFICULTIES.map((x) => h("button" + (x === diffTab ? ".on" : ""), { on: { click: () => { diffTab = x; render(); } } }, x))),
      field("density ×", slider(d.density_scale ?? 1, (v) => set("density_scale", v, true), { min: 0, max: 2, step: 0.05 })),
      field("same hand ≥", numberInput(d.same_hand_min_sec, (v) => v !== null && set("same_hand_min_sec", v), { min: 0, max: 2, step: 0.01 }), "seconds between strikes of one hand"),
      field("any event ≥", numberInput(d.any_event_min_sec, (v) => v !== null && set("any_event_min_sec", v), { min: 0, max: 2, step: 0.01 }), "seconds between any two gestures"),
      field("around hooks ≈", numberInput(d.hook_gap_sec, (v) => v !== null && set("hook_gap_sec", v), { min: 0, max: 2, step: 0.01 }), "comfortable seconds from a hook or uppercut to the strikes next to it"),
      field("around hooks ≥", numberInput(d.hook_min_sec, (v) => v !== null && set("hook_min_sec", v), { min: 0, max: 2, step: 0.01 }), "the least, in short runs of fast songs"),
      field("quick straights", numberInput(d.combo_max, (v) => v !== null && set("combo_max", Math.max(1, Math.round(v))), { min: 1, max: 16, step: 1 }), "in a row before a gap"),
      field("combo gap ≤", numberInput(d.combo_rest_sec, (v) => v !== null && set("combo_rest_sec", v), { min: 0, max: 2, step: 0.01 }), "the gap after quick straights is a beat, or this if a beat is longer"),
      field("around ducks ≥", numberInput(d.duck_buffer_sec, (v) => v !== null && set("duck_buffer_sec", v), { min: 0, max: 2, step: 0.01 }), "seconds free before and after a duck (twice that after an uppercut)"),
      field("duck to uppercut ≥", numberInput(d.duck_rise_sec, (v) => v !== null && set("duck_rise_sec", v), { min: 0, max: 2, step: 0.01 }), "seconds from a duck to an uppercut after it"),
      field("allow", h("span.checks", GROUP_NAMES.map((g) => h("label",
        h("input", { type: "checkbox", checked: allow.includes(g), on: { change: (ev) => set("allow", ev.target.checked ? [...new Set([...allow, g])] : allow.filter((x) => x !== g)) } }), " " + g)))));
  }

  function workoutForm() {
    const p = store.project;
    const wp = workoutParams(p);
    return h("div",
      field("seed", h("span.row", { style: { margin: 0 } },
        numberInput(p.seed, (v) => v !== null && store.change((pr) => { pr.seed = Math.round(v); }, { label: "seed" }), { step: 1, style: { width: "90px" }, id: "seed" }),
        h("button#btn-reroll", { title: "New random seed (R)", on: { click: tune.reroll } }, "🎲 re-roll"))),
      field("lead-in bars", numberInput(wp.lead_in_bars, (v) => v !== null && store.change((pr) => { pr.params.lead_in_bars = Math.max(0, Math.round(v)); }, { label: "lead-in" }), { min: 0, max: 16 })),
      field("curve", select(CURVES, wp.curve, (v) => store.change((pr) => { pr.params.curve = v; }, { label: "curve" })), "scales section density over the workout"),
      field("key", h("input", { type: "text", value: p.key || "", placeholder: "A minor", on: { change: (ev) => store.change((pr) => { pr.key = ev.target.value; }, { label: "key" }) } }), "for generated backing"),
      field("style", select([["", "plain"], ...STYLE_NAMES.map((s) => [s, s])], p.style || "", (v) => store.change((pr) => { if (v) pr.style = v; else delete pr.style; }, { label: "style" }), { id: "style" }), "the generated band"));
  }

  function stats() {
    const b = store.build;
    if (!b) return null;
    const tempo = tempoOf(b.arrangement);
    const secs = tempo.tickToSec(endTickOf(b.arrangement));
    const rows = DIFFICULTIES.map((d) => {
      const evs = b.gestures?.[d] || [];
      const counts = {};
      for (const e of evs) counts[groupOf(e.gesture)] = (counts[groupOf(e.gesture)] || 0) + 1;
      const locked = evs.filter((e) => e.locked).length;
      return { d, n: evs.length, pm: secs ? evs.length / (secs / 60) : 0, counts, locked };
    });
    return { secs, rows };
  }

  function statsTable() {
    const s = stats();
    if (!s) return h("div.empty", "no build");
    return h("div",
      h("div.muted", `length ${fmtTime(s.secs)} · build ${store.buildMs.toFixed(0)} ms`),
      h("table.stats#stats",
        h("tr", h("th", ""), h("th", "events"), h("th", "/min"), h("th", "locked"), GROUP_NAMES.map((g) => h("th", { title: g }, g.slice(0, 4)))),
        s.rows.map((r) => h("tr" + (r.d === store.diff ? ".cur" : ""), h("td", r.d), h("td", r.n), h("td", r.pm.toFixed(1)), h("td", r.locked),
          GROUP_NAMES.map((g) => h("td", r.n ? Math.round(((r.counts[g] || 0) / r.n) * 100) + "%" : "-"))))));
  }

  function problems() {
    const p = store.project;
    const out = [];
    for (const x of problemsOf(p)) out.push({ text: x, kind: "err" });
    if (store.buildError) out.push({ text: "build: " + store.buildError, kind: "err" });
    const b = store.build;
    for (const w of b?.warnings || []) out.push({ text: w, kind: "warn" });
    for (const u of b?.unmatchedEdits[store.diff] || []) out.push({ text: `edit matched nothing: ${u.op} @${u.tick}`, kind: "warn", tick: u.tick });
    if (b && !store.buildError) {
      const broken = checkRules(b.gestures[store.diff], store.diff, workoutParams(p), { tempo: b.arrangement.tempo, beatsPerBar: beatsPerBar(p) });
      for (const r of broken) out.push({ text: `${store.diff}: ${r.message}`, kind: "warn", tick: r.tick });
    }
    if (!out.length) return h("div.okbox#problems", "✓ no problems");
    return h("div.problems#problems", out.slice(0, 200).map((x) => x.tick !== undefined
      ? h("a", { title: "Show in timeline", on: { click: () => hooks.reveal && hooks.reveal(x.tick) } }, "⚠ " + x.text)
      : h("div", { className: x.kind === "err" ? "errbox" : "warnbox" }, x.text)),
      out.length > 200 ? h("div.muted", `…and ${out.length - 200} more`) : null);
  }

  function render() {
    const p = store.project;
    if (!p) return clear(el, h("div.empty", "No project open."));
    const secOk = !!p.sections[store.section];
    if (!secOk) scope = "defaults";
    clear(el,
      h("h3", "Workout"),
      workoutForm(),
      h("h3", "Difficulty"),
      difficultyForm(),
      h("h3", "Section params"),
      h("span.seg",
        h("button" + (scope === "defaults" ? ".on" : ""), { on: { click: () => { scope = "defaults"; render(); } } }, "all sections"),
        h("button" + (scope === "section" ? ".on" : "") + "#scope-section", { disabled: !secOk, on: { click: () => { scope = "section"; render(); } } }, `section ${store.section + 1}${secOk ? " · " + p.sections[store.section].kind : ""}`)),
      h("div.muted", { style: { fontSize: "11px", margin: "4px 0" } }, scope === "section" ? "Blue labels override the workout defaults for this section; ↺ removes the override." : "Blue labels are set here; the rest are core defaults."),
      sectionForm(),
      h("h3", "Stats"),
      statsTable(),
      h("h3", "Problems"),
      problems());
  }

  const live = liveRender(el, render);
  store.on("build", () => live());
  store.on("project", (r) => r.structural && live(true));
  store.on("section", () => live(true));
  store.on("diff", () => live());
  store.on("open", () => live(true));
  render();
  return tune;
}

export const fmtTime = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;

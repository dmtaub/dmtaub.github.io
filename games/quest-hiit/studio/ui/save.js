// Save: dev server -> quest-hiit/tracks/<id>/ (PUT per file); no server ->
// this browser (IndexedDB) plus "Zip" to download the folder.

import { bytesOf, trackJsonText } from "./core.js";
import * as storage from "./storage.js";
import { zip } from "./zip.js";
import { download } from "./dom.js";

export const ID_RE = /^[a-z0-9_]+$/;
const enc = new TextEncoder();

export function filesFor(store, extra = {}) {
  const p = store.project;
  const b = store.build;
  const files = [{ name: "studio.json", bytes: enc.encode(JSON.stringify(p, null, 2) + "\n") }];
  const wanted = new Set([...storage.referencedLoops(p), ...(p.song?.file ? [p.song.file] : []), ...(p.song?.audio ? [p.song.audio] : [])]);
  for (const f of wanted) {
    const bytes = store.doc.loops.get(f);
    if (bytes && /^loops\/[A-Za-z0-9_][A-Za-z0-9_.-]*\.(mid|wav|ogg|flac)$/.test(f)) files.push({ name: f, bytes });
  }
  // The chart only when the project is valid as it stands (not a placeholder build).
  if (b && !store.buildError && !store.metaProblems.length) {
    files.push({ name: "chart.mid", bytes: bytesOf(b.chartMid) });
    files.push({ name: "track.json", bytes: enc.encode(trackJsonText(b.trackJson)) });
  }
  if (extra.wav) files.push({ name: "backing.wav", bytes: extra.wav });
  return files;
}

// -> {where: "repo"|"browser", results}
export async function save(store, preview, { wav = false } = {}) {
  const id = store.project.meta.id;
  if (!ID_RE.test(id)) throw new Error(`track id "${id}" must match ^[a-z0-9_]+$ (set it in Import → Metadata)`);
  store.rebuildNow(); // flush a pending (debounced) rebuild so the chart matches the project
  const extra = wav ? { wav: await preview.backingWav() } : {};
  const files = filesFor(store, extra);
  // The browser copy is kept either way: it is the undo for a bad repo write
  // and the only store on a static deploy.
  await storage.saveUser(id, store.project, store.doc.loops);
  if (await storage.hasApi()) {
    const results = await storage.saveRepo(id, files);
    const bad = results.filter((r) => !r.ok);
    if (bad.length) throw new Error("save failed: " + bad.map((r) => `${r.name}: ${r.error}`).join("; "));
    store.doc.origin = "repo";
    store.doc.id = id;
    store.dirty = false;
    return { where: "repo", results, chart: files.some((f) => f.name === "chart.mid") };
  }
  store.doc.origin = "user";
  store.doc.id = id;
  store.dirty = false;
  return { where: "browser", results: files.map((f) => ({ name: f.name, ok: true })), chart: files.some((f) => f.name === "chart.mid") };
}

export async function downloadZip(store, preview, { wav = true } = {}) {
  const id = store.project.meta.id || "track";
  store.rebuildNow();
  const extra = wav ? { wav: await preview.backingWav() } : {};
  const files = filesFor(store, extra).map((f) => ({ name: `${id}/${f.name}`, bytes: f.bytes }));
  const bytes = zip(files);
  download(`${id}.zip`, bytes, "application/zip");
  return bytes;
}

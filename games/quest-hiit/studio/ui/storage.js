// Where projects come from and go to.
//   repo:  quest-hiit/tracks/<id>/ — read/write through the dev server's
//          /api/tracks, or read-only from ../tracks/ on a static deploy
//          (listing = tracks/index.json, written by `server.mjs --write-index`).
//   user:  IndexedDB in this browser (always available; the only writable
//          store on a static deploy).

const base = () => new URL("../", location.href);
const apiUrl = (p = "") => new URL("api/tracks" + p, base()).href;
const staticUrl = (p) => new URL("tracks/" + p, base()).href;

let apiState = null;

export async function hasApi() {
  if (apiState !== null) return apiState;
  try {
    const r = await fetch(apiUrl(), { headers: { Accept: "application/json" } });
    apiState = r.ok && (r.headers.get("content-type") || "").includes("json");
  } catch {
    apiState = false;
  }
  return apiState;
}

export async function listRepo() {
  try {
    const r = await fetch((await hasApi()) ? apiUrl() : staticUrl("index.json"));
    if (!r.ok) return [];
    const j = await r.json();
    return Array.isArray(j) ? j : j.tracks || [];
  } catch {
    return [];
  }
}

const fileUrl = async (id, file) => ((await hasApi()) ? apiUrl(`/${id}/${file}`) : staticUrl(`${id}/${file}`));

async function getBytes(id, file) {
  const r = await fetch(await fileUrl(id, file));
  if (!r.ok) throw new Error(`${id}/${file}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

export function referencedLoops(project) {
  const set = new Set();
  for (const s of project.sections || []) for (const l of s.backing?.loops || []) if (l.file) set.add(l.file);
  for (const l of project.loop_shelf || []) if (l.file) set.add(l.file);
  return [...set];
}

// -> {project, loops: Map}
export async function loadRepo(id, listing) {
  const text = new TextDecoder().decode(await getBytes(id, "studio.json"));
  const project = JSON.parse(text);
  const files = new Set([...referencedLoops(project), ...(project.song?.file ? [project.song.file] : []), ...(project.song?.audio ? [project.song.audio] : []), ...((listing && listing.loops) || [])]);
  const loops = new Map();
  for (const f of files) {
    try { loops.set(f, await getBytes(id, f)); } catch (e) { console.warn(e.message); }
  }
  return { project, loops };
}

// files: [{name, bytes}] -> [{name, ok, error?}]
export async function saveRepo(id, files) {
  const out = [];
  for (const f of files) {
    try {
      const r = await fetch(apiUrl(`/${id}/${f.name}`), { method: "PUT", body: f.bytes });
      const j = await r.json().catch(() => ({}));
      out.push({ name: f.name, ok: r.ok, error: r.ok ? null : j.error || "HTTP " + r.status });
    } catch (e) {
      out.push({ name: f.name, ok: false, error: e.message });
    }
  }
  return out;
}

export async function playBuildPresent() {
  try {
    const r = await fetch(new URL("play/index.html", base()).href, { method: "HEAD" });
    return r.ok;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------- IndexedDB
const DB = "quest-hiit-studio";
let dbp = null;
function db() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore("projects", { keyPath: "id" });
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
  }
  return dbp;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction("projects", mode);
    const r = fn(t.objectStore("projects"));
    t.oncomplete = () => res(r && r.result);
    t.onerror = () => rej(t.error);
  });
}

export async function listUser() {
  try {
    const all = await tx("readonly", (st) => st.getAll());
    return (all || []).map((r) => ({ id: r.id, title: r.project?.meta?.title || r.id, artist: r.project?.meta?.artist || "", license: r.project?.meta?.license || "", updated: r.updated, sections: r.project?.sections?.length || 0 }))
      .sort((a, b) => (b.updated || 0) - (a.updated || 0));
  } catch {
    return [];
  }
}

export async function loadUser(id) {
  const r = await tx("readonly", (st) => st.get(id));
  if (!r) throw new Error("no such project: " + id);
  return { project: r.project, loops: new Map(Object.entries(r.loops || {}).map(([k, v]) => [k, new Uint8Array(v)])) };
}

export async function saveUser(id, project, loops) {
  const rec = { id, project: structuredClone(project), loops: Object.fromEntries([...loops].map(([k, v]) => [k, v.slice().buffer])), updated: Date.now() };
  await tx("readwrite", (st) => st.put(rec));
}

export async function deleteUser(id) {
  await tx("readwrite", (st) => st.delete(id));
}

export async function userExists(id) {
  return !!(await tx("readonly", (st) => st.get(id)));
}

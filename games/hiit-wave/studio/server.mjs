#!/usr/bin/env node
// Track Studio dev server. Zero dependencies, Node 22.
//
//   node studio/server.mjs [--port 8000] [--host 127.0.0.1] [--tracks-dir DIR]
//                          [--play-dir DIR] [--live DIR] [--write-index]
//
//   /            -> redirect to /studio/
//   /studio/...  -> quest-hiit/studio (the tool, incl. studio/core)
//   /play/...    -> quest-hiit/build/web (the Godot web export)
//   /tracks/...  -> the tracks dir, read-only (index.json is computed when absent)
//   /api/tracks              GET  list of tracks
//   /api/tracks/<id>/<file>  GET | PUT   file in studio.json, track.json, chart.mid,
//                                       backing.wav, loops/<name>.(mid|wav|ogg|flac)
//   /api/live                only with --live: records play sessions into DIR
//                            (buildtools/live_server.mjs)
//
// Writes only ever land inside the tracks dir: the id must match ^[a-z0-9_]+$
// and the file must be one of the names above. --write-index writes
// <tracks>/index.json (the listing the static deploy reads) and exits.

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLive } from "../buildtools/live_server.mjs";
import { LOOP_FILE_RE, TRACK_ID_RE } from "./core/project.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

function parseArgs(argv) {
  const out = {
    port: 8000,
    host: "127.0.0.1",
    tracksDir: path.join(ROOT, "tracks"),
    playDir: path.join(ROOT, "build", "web"),
    live: null,
    writeIndex: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--port") out.port = Number(next());
    else if (a === "--host") out.host = next();
    else if (a === "--tracks-dir") out.tracksDir = path.resolve(next());
    else if (a === "--play-dir") out.playDir = path.resolve(next());
    else if (a === "--live") out.live = path.resolve(next());
    else if (a === "--write-index") out.writeIndex = true;
    else if (a === "-h" || a === "--help") {
      console.log("node studio/server.mjs [--port 8000] [--host 127.0.0.1] [--tracks-dir DIR] [--play-dir DIR] [--live DIR] [--write-index]");
      process.exit(0);
    }
  }
  return out;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".wasm": "application/wasm",
  ".pck": "application/octet-stream",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".mid": "audio/midi",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".zip": "application/zip",
};

const FIXED_FILES = new Set(["studio.json", "track.json", "chart.mid", "backing.wav"]);
const MAGIC = { ".mid": ["MThd", "MIDI"], ".wav": ["RIFF", "WAV"], ".ogg": ["OggS", "Ogg"], ".flac": ["fLaC", "FLAC"] };
const MAX_BODY = 128 * 1024 * 1024;

function allowedFile(file) {
  return FIXED_FILES.has(file) || (LOOP_FILE_RE.test(file) && !file.includes(".."));
}

function send(res, status, body, type = "text/plain; charset=utf-8", extra = {}) {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-cache", ...extra });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, JSON.stringify(obj), MIME[".json"]);

const typeOf = (p) => MIME[path.extname(p).toLowerCase()] || "application/octet-stream";

function sendFile(req, res, p, size) {
  res.writeHead(200, { "Content-Type": typeOf(p), "Content-Length": size, "Cache-Control": "no-cache" });
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(p).pipe(res);
}

// Serve a file from under `base`; refuses anything that resolves outside it.
async function serveStatic(req, res, base, rel) {
  let p = path.resolve(base, "." + path.posix.normalize("/" + decodeURIComponent(rel)));
  if (p !== base && !p.startsWith(base + path.sep)) return send(res, 403, "forbidden");
  let st;
  try {
    st = await fsp.stat(p);
    if (st.isDirectory()) {
      if (!req.url.split("?")[0].endsWith("/")) {
        return send(res, 301, "", undefined, { Location: req.url.split("?")[0] + "/" });
      }
      p = path.join(p, "index.html");
      st = await fsp.stat(p);
    }
  } catch {
    return send(res, 404, "not found");
  }
  sendFile(req, res, p, st.size);
}

async function readJson(p) {
  try { return JSON.parse(await fsp.readFile(p, "utf8")); } catch { return null; }
}

async function listTracks(tracksDir) {
  let names = [];
  try { names = await fsp.readdir(tracksDir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const d of names) {
    if (!d.isDirectory() || !TRACK_ID_RE.test(d.name)) continue;
    const dir = path.join(tracksDir, d.name);
    const studio = await readJson(path.join(dir, "studio.json"));
    const track = await readJson(path.join(dir, "track.json"));
    if (!studio && !track) continue;
    let loops = [];
    try { loops = (await fsp.readdir(path.join(dir, "loops"))).filter((f) => LOOP_FILE_RE.test("loops/" + f)).map((f) => "loops/" + f); } catch {}
    const meta = (studio && studio.meta) || {};
    out.push({
      id: d.name,
      title: meta.title || (track && track.title) || d.name,
      artist: meta.artist || (track && track.artist) || "",
      license: meta.license || (track && track.license) || "",
      has_studio: !!studio,
      has_chart: fs.existsSync(path.join(dir, "chart.mid")),
      sections: studio && Array.isArray(studio.sections) ? studio.sections.length : null,
      difficulties: (track && track.difficulties) || [],
      loops,
    });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

async function readBody(req) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > MAX_BODY) throw new Error("body too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function handleApi(req, res, opts, rest) {
  if (rest === "" || rest === "/") {
    if (req.method !== "GET") return send(res, 405, "method not allowed");
    return json(res, 200, { tracks: await listTracks(opts.tracksDir) });
  }
  const m = /^\/([^/]+)\/(.+)$/.exec(rest);
  if (!m) return json(res, 404, { error: "not found" });
  const id = m[1];
  const file = decodeURIComponent(m[2]);
  if (!TRACK_ID_RE.test(id)) return json(res, 400, { error: "bad id (want ^[a-z0-9_]+$)" });
  if (!allowedFile(file)) return json(res, 400, { error: "file not allowed: " + file });
  const dir = path.join(opts.tracksDir, id);
  const target = path.resolve(dir, file);
  if (!target.startsWith(path.resolve(opts.tracksDir) + path.sep)) return json(res, 403, { error: "forbidden" });

  if (req.method === "GET" || req.method === "HEAD") {
    try {
      return sendFile(req, res, target, (await fsp.stat(target)).size);
    } catch {
      return json(res, 404, { error: "not found" });
    }
  }
  if (req.method === "PUT") {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 413, { error: e.message }); }
    if (file.endsWith(".json")) {
      try { JSON.parse(body.toString("utf8")); } catch { return json(res, 400, { error: "invalid JSON" }); }
    }
    const magic = MAGIC[path.extname(file)];
    if (magic && body.subarray(0, 4).toString("latin1") !== magic[0]) return json(res, 400, { error: `not a ${magic[1]} file` });
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const tmp = target + ".tmp-" + process.pid;
    await fsp.writeFile(tmp, body);
    await fsp.rename(tmp, target);
    return json(res, 200, { ok: true, id, file, bytes: body.length });
  }
  return send(res, 405, "method not allowed");
}

function createServer(opts, live) {
  return http.createServer(async (req, res) => {
    try {
      const url = req.url.split("?")[0];
      if (url === "/" || url === "") return send(res, 302, "", undefined, { Location: "/studio/" });
      if (url === "/api/tracks" || url.startsWith("/api/tracks/")) {
        return await handleApi(req, res, opts, url.slice("/api/tracks".length));
      }
      if (live && (url === "/api/live" || url.startsWith("/api/live/"))) {
        return await live.handle(req, res, url.slice("/api/live".length));
      }
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "method not allowed");
      if (url === "/studio" || url === "/play" || url === "/tracks") return send(res, 301, "", undefined, { Location: url + "/" });
      if (url.startsWith("/studio/")) return await serveStatic(req, res, HERE, url.slice("/studio".length));
      if (url.startsWith("/play/")) {
        if (!fs.existsSync(path.join(opts.playDir, "index.html"))) {
          return send(res, 404, "The web build is not present. Run: npm run build:quest-hiit");
        }
        return await serveStatic(req, res, opts.playDir, url.slice("/play".length));
      }
      if (url === "/tracks/index.json" && !fs.existsSync(path.join(opts.tracksDir, "index.json"))) {
        return json(res, 200, { tracks: await listTracks(opts.tracksDir) });
      }
      if (url.startsWith("/tracks/")) return await serveStatic(req, res, path.resolve(opts.tracksDir), url.slice("/tracks".length));
      return send(res, 404, "not found");
    } catch (e) {
      console.error(e);
      if (!res.headersSent) send(res, 500, String(e && e.message || e));
      else res.end();
    }
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.writeIndex) {
    const tracks = await listTracks(opts.tracksDir);
    const p = path.join(opts.tracksDir, "index.json");
    await fsp.writeFile(p, JSON.stringify({ tracks }, null, 2) + "\n");
    console.log("wrote " + p + " (" + tracks.length + " tracks)");
    return;
  }
  const live = opts.live ? createLive(opts.live) : null;
  const server = createServer(opts, live);
  server.listen(opts.port, opts.host, () => {
    const addr = server.address();
    console.log(`Track Studio: http://${opts.host}:${addr.port}/studio/`);
    console.log(`  tracks: ${opts.tracksDir}`);
    console.log(`  play:   ${opts.playDir}${fs.existsSync(path.join(opts.playDir, "index.html")) ? "" : " (missing: npm run build:quest-hiit)"}`);
    if (live) {
      console.log(`  live:   ${opts.live} (node buildtools/live_report.mjs --follow)`);
      live.connect(addr.port);
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

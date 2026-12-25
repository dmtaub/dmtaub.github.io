// Fetch drum grooves from the Groove MIDI Dataset (Google Magenta, CC BY 4.0)
// and turn a selection into playable workouts in tracks/gmd_<style>_<bpm>/.
//
//   node studio/cli.mjs fetch-grooves [--count 6] [--styles funk,rock,...]
//        [--bpm-min 96] [--bpm-max 150] [--list] [--no-audio]
//
// One download (~3 MB zip, cached in studio/.cache/), no scraping. Each track's
// studio.json/track.json carries license CC-BY-4.0 and the required credit.
// Dataset: https://magenta.tensorflow.org/datasets/groove
//   Gillick, Roberts, Engel, Eck, Bamman. "Learning to Groove with Inverse
//   Sequence Transformations." ICML 2019.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { parseMidi } from '../core/midi.js';
import { importLoop } from '../core/importer.js';
import { newProject, newSection, validate } from '../core/project.js';

export const ZIP_URL = 'https://storage.googleapis.com/magentadata/datasets/groove/groove-v1.0.0-midionly.zip';
export const SOURCE_URL = 'https://magenta.tensorflow.org/datasets/groove';
export const LICENSE = 'CC-BY-4.0';

export function creditFor(row) {
  return `Drums: "${row.style}" performed by ${row.drummer}, Groove MIDI Dataset by Google Magenta ` +
    `(Gillick et al., ICML 2019), CC BY 4.0, ${SOURCE_URL}. Arranged for Quest HIIT Beat.`;
}

/** Minimal zip reader (central directory; stored or deflated entries). */
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad zip central directory');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    entries.set(name, () => {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const raw = buf.subarray(start, start + csize);
      if (method === 0) return Buffer.from(raw);
      if (method === 8) return zlib.inflateRawSync(raw);
      throw new Error(`zip method ${method} unsupported (${name})`);
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export function parseInfoCsv(text) {
  const lines = text.trim().split(/\r?\n/);
  const head = lines.shift().split(',');
  return lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [head[i], v])))
    .map((r) => ({ ...r, bpm: Number(r.bpm), duration: Number(r.duration) }));
}

/** Deterministic pick: one groove per style (longest, BPM in range), styles in order. */
export function pick(rows, { count = 6, styles = null, bpmMin = 96, bpmMax = 150 } = {}) {
  const ok = rows.filter((r) => r.beat_type === 'beat' && r.time_signature === '4-4' &&
    r.duration >= 30 && r.bpm >= bpmMin && r.bpm <= bpmMax);
  const byStyle = new Map();
  for (const r of ok) {
    const style = r.style.split('/')[0];
    const best = byStyle.get(style);
    if (!best || r.duration > best.duration || (r.duration === best.duration && r.midi_filename < best.midi_filename)) byStyle.set(style, r);
  }
  const order = styles || [...byStyle.keys()].sort();
  return order.filter((s) => byStyle.has(s)).slice(0, count).map((s) => ({ ...byStyle.get(s), style_root: s }));
}

export function trackId(row) {
  return `gmd_${row.style_root}_${row.bpm}`.toLowerCase().replace(/[^a-z0-9_]+/g, '_');
}

/** A workout around one groove: drums drive the gestures, generated bass/pad underneath. */
export function grooveProject(row, loopFile, info) {
  const id = trackId(row);
  const bpm = row.bpm;
  const drums = { file: loopFile, track: null, role: 'drums', transpose: 0, gain: 1 };
  const sec = (kind, bars, intensity, withDrums, gen) => newSection({
    kind, bars, bpm, intensity, params: { density: intensity },
    backing: { generated: gen, loops: withDrums ? [{ ...drums }] : [] },
    gesture_source: withDrums ? 'loop:0' : 'generated',
  });
  const p = newProject({
    id, title: `${row.style_root[0].toUpperCase()}${row.style_root.slice(1)} Groove ${bpm}`,
    artist: `Groove MIDI Dataset (${row.drummer})`, license: LICENSE, credit: creditFor(row), source_url: SOURCE_URL,
    seed: 4000 + bpm,
    sections: [
      sec('warmup', 8, 0.35, true, ['bass', 'pad']),
      sec('work', 32, 0.7, true, ['bass', 'pad']),
      sec('rest', 8, 0.15, false, ['pad']),
      sec('work', 32, 0.85, true, ['bass', 'pad', 'lead']),
      sec('rest', 8, 0.15, false, ['pad']),
      sec('work', 24, 0.9, true, ['bass', 'pad', 'lead']),
      sec('cooldown', 8, 0.3, true, ['pad']),
    ],
  });
  p.loop_shelf = [{ file: loopFile, name: path.basename(loopFile), role: 'drums', track: null, bars: info.bars, bpm: info.bpm }];
  return p;
}

async function download(cacheDir) {
  const zipPath = path.join(cacheDir, path.basename(ZIP_URL));
  if (fs.existsSync(zipPath)) return fs.readFileSync(zipPath);
  console.log(`fetch  ${ZIP_URL}`);
  const res = await fetch(ZIP_URL);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(zipPath, buf);
  return buf;
}

/** Returns the ids written. `opt` = CLI options; `dirs.tracks` = output root. */
export async function fetchGrooves(opt, dirs, cacheDir) {
  const zip = readZip(await download(cacheDir));
  const info = zip.get('groove/info.csv');
  if (!info) throw new Error('info.csv missing from the dataset zip');
  const rows = parseInfoCsv(info().toString('utf8'));
  if (opt.list) {
    const styles = new Map();
    for (const r of rows) if (r.beat_type === 'beat') styles.set(r.style.split('/')[0], (styles.get(r.style.split('/')[0]) || 0) + 1);
    for (const [s, n] of [...styles].sort()) console.log(`${s.padEnd(14)} ${n} grooves`);
    return [];
  }
  const picks = pick(rows, {
    count: Number(opt.count || 6), styles: opt.styles ? opt.styles.split(',') : null,
    bpmMin: Number(opt['bpm-min'] || 96), bpmMax: Number(opt['bpm-max'] || 150),
  });
  const ids = [];
  for (const row of picks) {
    const entry = zip.get(`groove/${row.midi_filename}`);
    if (!entry) { console.log(`skip   ${row.midi_filename}: not in zip`); continue; }
    const bytes = entry();
    const loopInfo = importLoop(parseMidi(new Uint8Array(bytes)));
    const loopFile = `loops/${path.basename(row.midi_filename)}`;
    const project = grooveProject(row, loopFile, loopInfo);
    const problems = validate(project);
    if (problems.length) throw new Error(`${project.meta.id}: ${problems.map((x) => `${x.path}: ${x.message}`).join('; ')}`);
    const folder = path.join(dirs.tracks, project.meta.id);
    const projPath = path.join(folder, 'studio.json');
    if (fs.existsSync(projPath) && !opt.force) { console.log(`keep   ${project.meta.id} (exists; --force to replace)`); ids.push(project.meta.id); continue; }
    fs.mkdirSync(path.join(folder, 'loops'), { recursive: true });
    fs.writeFileSync(path.join(folder, loopFile), bytes);
    fs.writeFileSync(projPath, JSON.stringify(project, null, 2) + '\n');
    console.log(`groove ${project.meta.id}: ${row.style} by ${row.drummer}, ${row.bpm} bpm, ${loopInfo.bars} bar loop`);
    ids.push(project.meta.id);
  }
  return ids;
}

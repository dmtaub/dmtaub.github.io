#!/usr/bin/env node
// Track Studio CLI (Node 22, no dependencies). Run from anywhere:
//
//   node studio/cli.mjs build [ids...] [--force] [--no-audio]
//   node studio/cli.mjs check [ids...]
//   node studio/cli.mjs import song.mid --id my_song [--title T] [--artist A]
//        [--license CC0|CC-BY-4.0|PD|own|unknown] [--credit C] [--source-url U]
//        [--as song|loop] [--section N] [--role R] [--seed N] [--strip-drums] [--no-audio]
//   node studio/cli.mjs import song.mp3 --id my_song [...]   (a recording: finds its drum sounds; needs ffmpeg unless 16-bit WAV)
//   node studio/cli.mjs render <id> [--force]
//   node studio/cli.mjs fetch-grooves [--count 6] [--styles a,b] [--bpm-min 96] [--bpm-max 150] [--list] [--force] [--no-audio]
//        (CC BY 4.0 drum grooves from Google Magenta's Groove MIDI Dataset -> tracks/gmd_*)
//
// QH_NO_AUDIO=1 is --no-audio for build and import; it also reaches them through
// `npm run dev:quest-hiit` and `build:quest-hiit`.
//
// Common: --tracks-dir DIR (default quest-hiit/tracks), --hits-dir DIR
// (default quest-hiit/audio/hits). See studio/README.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildTrack } from './core/build.js';
import { readChart } from './core/chart_io.js';
import { DIFFICULTIES } from './core/gestures.js';
import { parseMidi, writeMidi } from './core/midi.js';
import { importAudio, isAudioName, isExactAudio, mixRecording } from './core/audio.js';
import { importLoop, importSong } from './core/importer.js';
import { audioFile, newProject, newSection, problemText, referencedFiles, validate } from './core/project.js';
import { SAMPLE_RATE, renderBacking, renderGestures } from './core/synth.js';
import { HIT_KINDS, hitSound } from './core/hit_sounds.js';
import { decodeWav, encodeWav } from './core/wav.js';
import { fetchGrooves } from './tools/grooves.mjs';

const STUDIO = path.dirname(fileURLToPath(import.meta.url));
const QUEST = path.dirname(STUDIO);
const RENDER_CODE = ['synth.js', 'wav.js', 'midi.js', 'audio.js'].map((f) => path.join(STUDIO, 'core', f));

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (['force', 'no-audio', 'strip-drums', 'list'].includes(k)) opt[k] = true;
      else opt[k] = argv[++i];
    } else pos.push(a);
  }
  return { pos, opt };
}

const noAudioEnv = () => !['', '0', undefined].includes(process.env.QH_NO_AUDIO);

const readBytes = (p) => new Uint8Array(fs.readFileSync(p));
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const projectPath = (folder) => path.join(folder, 'studio.json');
const strip = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

const rel = (p) => path.relative(process.cwd(), p) || p;

function writeIfChanged(p, data) {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  try { if (fs.readFileSync(p).equals(buf)) return false; } catch { /* missing */ }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, buf);
  return true;
}

function projectIds(tracksDir, ids) {
  const all = fs.existsSync(tracksDir) ? fs.readdirSync(tracksDir).filter((d) => fs.existsSync(projectPath(path.join(tracksDir, d)))).sort() : [];
  if (!ids.length) return all;
  for (const id of ids) if (!all.includes(id)) throw new Error(`no ${rel(projectPath(path.join(tracksDir, id)))}`);
  return ids;
}

function loadProject(tracksDir, id) {
  const folder = path.join(tracksDir, id);
  const project = readJson(projectPath(folder));
  const files = new Map();
  for (const f of referencedFiles(project)) {
    const p = path.join(folder, f);
    if (!fs.existsSync(p)) throw new Error(`${id}: missing ${f}`);
    files.set(f, readBytes(p));
  }
  return { folder, project, files };
}

function build(tracksDir, id) {
  const { folder, project, files } = loadProject(tracksDir, id);
  const res = buildTrack(project, files);
  for (const w of res.warnings) console.warn(`  warning ${id}: ${w}`);
  for (const d of DIFFICULTIES) for (const e of res.unmatchedEdits[d]) console.warn(`  edit not matched ${id} ${d}: ${JSON.stringify(e)}`);
  return { folder, project, res };
}

// ---------------- audio ----------------

/**
 * How this machine's ffmpeg can write Ogg Vorbis: ffmpeg args, or null for WAV.
 * Many builds (e.g. Homebrew's default formula) ship without libvorbis; the
 * native "vorbis" encoder then works with -strict experimental and stereo.
 */
function haveFfmpeg() {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  if (/^\s*A\S*\s+libvorbis\b/m.test(r.stdout)) return ['-c:a', 'libvorbis'];
  if (/^\s*A\S*\s+vorbis\b/m.test(r.stdout)) return ['-c:a', 'vorbis', '-strict', 'experimental', '-ac', '2'];
  return null;
}

// Vorbis quality. The gesture stems are only for Track Preview, and every track
// carries three: small ones keep the web download (one .pck, and GitHub Pages
// refuses files over 100 MB) from filling up with them.
const BACKING_QUALITY = 4, STEM_QUALITY = 0;

function newest(paths) { return Math.max(0, ...paths.filter((p) => fs.existsSync(p)).map((p) => fs.statSync(p).mtimeMs)); }

/** Path of an existing render of `base` (.ogg or .wav) newer than inputs, else null. */
function fresh(base, inputs) {
  const t = newest(inputs);
  for (const ext of ['.ogg', '.wav']) {
    const p = base + ext;
    if (fs.existsSync(p) && fs.statSync(p).mtimeMs >= t) return p;
  }
  return null;
}

/** Any audio file -> stereo Float32Array[] at SAMPLE_RATE. */
function decodeAudio(file) {
  const r = spawnSync('ffmpeg', ['-loglevel', 'error', '-i', file, '-map', '0:a:0', '-f', 'f32le', '-ac', '2', '-ar', String(SAMPLE_RATE), '-'],
    { maxBuffer: 2 ** 31 - 1 });
  if (r.status === 0) {
    const n = Math.floor(r.stdout.length / 8);
    const all = new Float32Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + n * 8));
    const out = [new Float32Array(n), new Float32Array(n)];
    for (let i = 0; i < n; i++) { out[0][i] = all[2 * i]; out[1][i] = all[2 * i + 1]; }
    return out;
  }
  if (r.error?.code === 'ENOENT' && /\.wav$/i.test(file)) {
    const w = decodeWav(readBytes(file));
    if (w.sampleRate === SAMPLE_RATE) return [w.channels[0], w.channels[1] || w.channels[0]];
  }
  throw new Error(r.error?.code === 'ENOENT' ? `${rel(file)}: needs ffmpeg (without it only 44.1 kHz 16-bit WAV works)`
    : `${rel(file)}: ${(r.stderr || '').toString().trim().split('\n').pop() || 'cannot decode'}`);
}

/** Write channels as <base>.ogg (ffmpeg) or <base>.wav; removes the other one. */
function writeAudio(base, channels, ffmpeg, quality = BACKING_QUALITY) {
  const wav = encodeWav(channels, SAMPLE_RATE);
  let out = base + '.wav';
  if (ffmpeg) {
    const tmp = path.join(os.tmpdir(), `qh-${process.pid}-${path.basename(base)}.wav`);
    fs.writeFileSync(tmp, wav);
    const r = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', tmp, ...ffmpeg, '-q:a', String(quality), '-map_metadata', '-1', base + '.ogg'], { encoding: 'utf8' });
    fs.rmSync(tmp, { force: true });
    if (r.status === 0) out = base + '.ogg';
    else {
      console.log(`ffmpeg could not write ${path.basename(base)}.ogg; wrote .wav instead (${(r.stderr || '').trim().split('\n').pop()})`);
      fs.rmSync(base + '.ogg', { force: true });
      fs.writeFileSync(out, wav);
    }
  } else fs.writeFileSync(out, wav);
  const other = out.endsWith('.ogg') ? base + '.wav' : base + '.ogg';
  fs.rmSync(other, { force: true });
  return out;
}

function renderTrackAudio(folder, timing, force, ffmpeg) {
  const chart = path.join(folder, 'chart.mid');
  const recording = timing?.audio ? path.join(folder, timing.audio) : null;
  if (recording && !fs.existsSync(recording)) return `skipped: ${timing.audio} is not here (recordings are not committed)`;
  const inputs = [chart, ...RENDER_CODE, ...(recording ? [recording] : [])];
  const jobs = [['backing', null], ...DIFFICULTIES.map((d) => [`gestures_${d}`, d])];
  const todo = force ? jobs : jobs.filter(([name]) => !fresh(path.join(folder, name), inputs));
  if (!todo.length) return 'up to date';
  const t0 = Date.now();
  const c = timing || readChart(readBytes(chart));
  const endTick = c.endTick;
  for (const [name, d] of todo) {
    const ch = d === null ? backing(c, endTick, recording) : renderGestures(c.gestures[d] || [], c.tempo, { endTick });
    writeAudio(path.join(folder, name), ch, ffmpeg, d === null ? BACKING_QUALITY : STEM_QUALITY);
  }
  return `rendered ${todo.map(([n]) => n).join(', ')} (${((Date.now() - t0) / 1000).toFixed(1)}s)`;
}

function backing(c, endTick, recording) {
  if (!recording) return renderBacking(c, { endTick });
  return mixRecording(decodeAudio(recording), c.backingTracks.length ? renderBacking(c, { endTick }) : null);
}

/** The sounds the game plays when a move lands. */
function writeHits(hitsDir) {
  let n = 0;
  for (const kind of HIT_KINDS) if (writeIfChanged(path.join(hitsDir, `${kind}.wav`), encodeWav([hitSound(kind, SAMPLE_RATE)], SAMPLE_RATE))) n++;
  return n;
}

// ---------------- commands ----------------

const timingOf = (res, project) => ({ tempo: res.arrangement.tempo, backingTracks: res.arrangement.backingTracks,
  gestures: res.gestures, endTick: res.arrangement.endTick, audio: audioFile(project) });

function cmdBuild(ids, opt, dirs) {
  const built = [];
  for (const id of projectIds(dirs.tracks, ids)) {
    const { folder, project, res } = build(dirs.tracks, id);
    const a = writeIfChanged(path.join(folder, 'chart.mid'), res.chartMid);
    const b = writeIfChanged(path.join(folder, 'track.json'), res.trackJson);
    console.log(`chart  ${id}: ${a || b ? 'written' : 'unchanged'} (events ${DIFFICULTIES.map((d) => `${d} ${res.stats.event_counts[d]}`).join(', ')})`);
    built.push({ id, folder, project, res });
  }
  if (opt['no-audio'] || noAudioEnv()) {
    console.log('audio  skipped (--no-audio / QH_NO_AUDIO); existing files left as they are');
    return 0;
  }
  const ffmpeg = haveFfmpeg();
  if (!ffmpeg) console.log('no ffmpeg with a Vorbis encoder: audio written as .wav (fine for Godot; larger files)');
  console.log(`hits   ${rel(dirs.hits)}: ${writeHits(dirs.hits)} written`);
  for (const { id, folder, project, res } of built) {
    console.log(`audio  ${id}: ${renderTrackAudio(folder, timingOf(res, project), opt.force, ffmpeg)}`);
  }
  // chart-only tracks (no studio.json): backing when missing
  if (!ids.length && fs.existsSync(dirs.tracks)) {
    for (const id of fs.readdirSync(dirs.tracks).sort()) {
      const folder = path.join(dirs.tracks, id);
      if (built.some((b) => b.id === id) || !fs.existsSync(path.join(folder, 'chart.mid'))) continue;
      if (['.ogg', '.wav'].some((e) => fs.existsSync(path.join(folder, 'backing' + e)))) continue;
      const c = readChart(readBytes(path.join(folder, 'chart.mid')));
      writeAudio(path.join(folder, 'backing'), renderBacking(c), ffmpeg);
      console.log(`audio  ${id}: rendered backing (chart only)`);
    }
  }
  return 0;
}

function cmdCheck(ids, opt, dirs) {
  const stale = [];
  const list = projectIds(dirs.tracks, ids);
  for (const id of list) {
    const { folder, res } = build(dirs.tracks, id);
    for (const [name, want] of [['chart.mid', Buffer.from(res.chartMid)], ['track.json', Buffer.from(res.trackJson, 'utf8')]]) {
      const p = path.join(folder, name);
      if (!fs.existsSync(p) || !fs.readFileSync(p).equals(want)) stale.push(rel(p));
    }
  }
  if (stale.length) {
    console.log(`stale (run node studio/cli.mjs build):\n  ${stale.join('\n  ')}`);
    return 1;
  }
  console.log(`ok: ${list.length} track(s) up to date`);
  return 0;
}

/** Project metadata given on the command line. */
const metaOptions = (opt) => strip({ title: opt.title, artist: opt.artist, license: opt.license, credit: opt.credit, source_url: opt['source-url'] });

const describeSections = (project) => `sections ${project.sections.map((s) => `${s.kind}x${s.bars}`).join(' ')}`;

/** A whole song replaces the project, so it needs --force when there is one. */
function refuseReplacing(folder, opt) {
  const p = projectPath(folder);
  if (fs.existsSync(p) && !opt.force) throw new Error(`${rel(p)} exists (--force to replace)`);
}

function assertValid(project) {
  const problems = validate(project);
  if (problems.length) throw new Error(problemText(problems));
}

/** Write studio.json and `files` ({"loops/x.mid": bytes}), then build the track. */
function writeImport(folder, project, files, opt, dirs) {
  assertValid(project);
  fs.mkdirSync(path.join(folder, 'loops'), { recursive: true });
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), bytes);
  fs.writeFileSync(projectPath(folder), JSON.stringify(project, null, 2) + '\n');
  const written = Object.keys(files).map((name) => rel(path.join(folder, name)) + (name === audioFile(project) ? ' (not committed)' : ''));
  console.log(`wrote  ${[rel(projectPath(folder)), ...written].join(', ')}`);
  return cmdBuild([opt.id], opt, dirs);
}

function cmdImport(args, opt, dirs) {
  const src = args[0];
  if (!src || !opt.id) throw new Error('usage: import <file.mid|audio file> --id <id> [--as song|loop]');
  const folder = path.join(dirs.tracks, opt.id);
  if (isAudioName(src)) return cmdImportAudio(src, folder, opt, dirs);
  const bytes = readBytes(src);
  const midi = parseMidi(bytes);
  const file = `loops/${path.basename(src).replace(/[^\w.-]+/g, '_')}`;
  const as = opt.as || 'song';
  let project;
  if (as === 'song') {
    refuseReplacing(folder, opt);
    project = importSong(midi, { id: opt.id, file, seed: Number(opt.seed || 0), strip_drums: !!opt['strip-drums'], ...metaOptions(opt) });
    console.log(`song   ${opt.id}: gestures from ${project.song.gesture_from}; ${describeSections(project)}`);
  } else if (as === 'loop') project = stackLoop(folder, midi, file, opt);
  else throw new Error('--as song|loop');
  return writeImport(folder, project, { [file]: bytes }, opt, dirs);
}

/** The project in `folder` (a new one if missing) with the loop added to --section, or to every section. */
function stackLoop(folder, midi, file, opt) {
  const info = importLoop(midi);
  const role = opt.role || info.role;
  console.log(`loop   ${file}: role ${role} (guess ${info.role}), ${info.bars} bar(s), ${info.bpm} bpm, tracks ${info.tracks.map((t) => `${t.index}:${t.name || '-'}=${t.role}`).join(' ')}`);
  const meta = metaOptions(opt);
  const project = fs.existsSync(projectPath(folder)) ? readJson(projectPath(folder))
    : newProject({ id: opt.id, ...meta, sections: [newSection({ kind: 'work', bars: Math.max(8, info.bars), bpm: info.bpm, backing: { generated: [], loops: [] } })] });
  Object.assign(project.meta, meta);
  const targets = opt.section !== undefined ? [Number(opt.section)] : project.sections.map((_, i) => i);
  for (const i of targets) {
    const s = project.sections[i];
    if (!s) throw new Error(`no section ${i}`);
    s.backing = s.backing || { generated: [], loops: [] };
    s.backing.loops = s.backing.loops || [];
    s.backing.loops.push({ file, track: null, role, transpose: 0, gain: 1 });
    if (role === 'drums' && s.kind !== 'rest' && (s.gesture_source || 'generated') === 'generated') s.gesture_source = `loop:${s.backing.loops.length - 1}`;
  }
  return project;
}

function cmdImportAudio(src, folder, opt, dirs) {
  if (opt.as === 'loop') throw new Error('a recording can only be imported as a song');
  refuseReplacing(folder, opt);
  const base = path.basename(src).replace(/\.[^.]*$/, '').replace(/[^\w-]+/g, '_');
  const exact = isExactAudio(src);
  const audio = `loops/${base}${exact ? path.extname(src).toLowerCase() : '.wav'}`;
  const channels = decodeAudio(src);
  const { project, midi, analysis } = importAudio(channels, SAMPLE_RATE, { id: opt.id, audio, file: `loops/${base}.mid`, seed: Number(opt.seed || 0),
    ...metaOptions(opt), title: opt.title || base });
  assertValid(project);
  const count = (k) => analysis.onsets.filter((o) => o.kind === k).length;
  console.log(`audio  ${opt.id}: ${analysis.bpm.toFixed(1)} bpm${analysis.steady ? '' : ' (tempo varies)'}; ${['kick', 'snare', 'hat', 'open_hat', 'crash'].map((k) => `${k} ${count(k)}`).join(', ')}; ${describeSections(project)}`);
  return writeImport(folder, project, { [audio]: exact ? readBytes(src) : encodeWav(channels, SAMPLE_RATE), [project.song.file]: writeMidi(midi) }, opt, dirs);
}

function cmdRender(args, opt, dirs) {
  const id = args[0];
  if (!id) throw new Error('usage: render <id>');
  const folder = path.join(dirs.tracks, id);
  const ffmpeg = haveFfmpeg();
  writeHits(dirs.hits);
  let timing = null;
  if (fs.existsSync(projectPath(folder))) {
    const { project, res } = build(dirs.tracks, id);
    timing = timingOf(res, project);
  }
  console.log(`audio  ${id}: ${renderTrackAudio(folder, timing, true, ffmpeg)}`);
  return 0;
}

export function main(argv) {
  const [cmd, ...rest] = argv;
  const { pos, opt } = parseArgs(rest);
  const dirs = {
    tracks: path.resolve(opt['tracks-dir'] || path.join(QUEST, 'tracks')),
    hits: path.resolve(opt['hits-dir'] || path.join(QUEST, 'audio', 'hits')),
  };
  switch (cmd) {
    case 'build': return cmdBuild(pos, opt, dirs);
    case 'check': return cmdCheck(pos, opt, dirs);
    case 'import': return cmdImport(pos, opt, dirs);
    case 'render': return cmdRender(pos, opt, dirs);
    case 'fetch-grooves': return fetchGrooves(opt, dirs, path.join(STUDIO, '.cache')).then((ids) => (ids.length ? cmdBuild(ids, opt, dirs) : 0));
    default:
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 18).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
      return cmd ? 2 : 0;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  Promise.resolve().then(() => main(process.argv.slice(2)))
    .then((code) => { process.exitCode = code; }, (e) => { console.error(`error: ${e.message}`); process.exitCode = 1; });
}

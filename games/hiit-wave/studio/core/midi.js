// Standard MIDI File reader/writer (format 0/1), no dependencies.
//
//   const mid = parseMidi(bytes)   // {format, ppq, tracks:[{name, events, endTick}]}
//   const bytes = writeMidi(mid)   // Uint8Array, running status on
//   const tm = TempoMap.fromMidi(mid); tm.tickToSec(960)
//
// Events use ABSOLUTE ticks. Note on/off pairs become one event
// {type:"note", tick, channel, note, vel, dur} (FIFO per channel+note; a note
// never closed runs to the end of its track). Other event types:
//   {type:"cc", channel, controller, value}      {type:"program", channel, program}
//   {type:"pitchbend", channel, value}  (0..16383) {type:"aftertouch", channel, value}
//   {type:"polytouch", channel, note, value}
//   {type:"meta", meta, data:Uint8Array, text?, tempo?, num?, den?}
//       text for 0x01..0x07; tempo (usec per quarter) for 0x51; num/den for 0x58
//   {type:"sysex", status:0xF0|0xF7, data:Uint8Array}
// End-of-track metas are not kept as events: the track's `endTick` holds it.

import { firstIndex } from './search.js';

export const META = {
  TEXT: 0x01, COPYRIGHT: 0x02, TRACK_NAME: 0x03, INSTRUMENT: 0x04, LYRIC: 0x05,
  MARKER: 0x06, CUE: 0x07, END_OF_TRACK: 0x2f, TEMPO: 0x51, TIME_SIGNATURE: 0x58,
  KEY_SIGNATURE: 0x59,
};
export const DEFAULT_TEMPO_US = 500000; // 120 BPM
export const DRUM_CHANNEL = 9;

/** Nearest value a note velocity (1..127) or a tempo event (usec per quarter) can hold. */
export const clampVel = (v) => Math.max(1, Math.min(127, Math.round(v)));
export const clampUs = (us) => Math.max(1, Math.min(0xffffff, Math.round(us)));
export const bpmToUs = (bpm) => clampUs(60000000 / bpm);

const enc = new TextEncoder();
const dec = new TextDecoder();

// ---------------- event constructors ----------------

export const ev = {
  note: (tick, channel, note, vel, dur) => ({ tick, type: 'note', channel, note, vel, dur: Math.max(1, dur | 0) }),
  program: (tick, channel, program) => ({ tick, type: 'program', channel, program }),
  cc: (tick, channel, controller, value) => ({ tick, type: 'cc', channel, controller, value }),
  text: (tick, meta, text) => ({ tick, type: 'meta', meta, data: enc.encode(text), text }),
  tempo: (tick, bpm) => ev.tempoUs(tick, bpmToUs(bpm)),
  tempoUs: (tick, us) => ({ tick, type: 'meta', meta: META.TEMPO, data: u24(us), tempo: us }),
  timeSignature: (tick, num = 4, den = 4) => ({
    tick, type: 'meta', meta: META.TIME_SIGNATURE,
    data: Uint8Array.of(num, Math.log2(den) | 0, 24, 8), num, den,
  }),
};

function u24(n) { return Uint8Array.of((n >> 16) & 255, (n >> 8) & 255, n & 255); }

/** A new track {name, events} with a track-name meta at tick 0. */
export function namedTrack(name, events = []) {
  return { name, events: [ev.text(0, META.TRACK_NAME, name), ...events] };
}

// ---------------- reading ----------------

const DATA_LEN = { 0x80: 2, 0x90: 2, 0xa0: 2, 0xb0: 2, 0xc0: 1, 0xd0: 1, 0xe0: 2 };

/** Parse SMF bytes (Uint8Array | ArrayBuffer). Throws on malformed input. */
export function parseMidi(input) {
  const buf = input instanceof Uint8Array ? input : new Uint8Array(input);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 0;
  const chunk = () => {
    if (pos + 8 > buf.length) throw new Error('truncated chunk header');
    const id = String.fromCharCode(...buf.subarray(pos, pos + 4));
    const len = dv.getUint32(pos + 4);
    const body = buf.subarray(pos + 8, Math.min(buf.length, pos + 8 + len));
    pos += 8 + len;
    return [id, body];
  };
  const [id, hdr] = chunk();
  if (id !== 'MThd' || hdr.length < 6) throw new Error('not a MIDI file');
  const hv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
  const format = hv.getUint16(0), ntrk = hv.getUint16(2), div = hv.getUint16(4);
  if (div & 0x8000) throw new Error('SMPTE time division not supported');
  const tracks = [];
  while (tracks.length < ntrk && pos < buf.length) {
    const [cid, body] = chunk();
    if (cid === 'MTrk') tracks.push(parseTrack(body));
  }
  return { format, ppq: div, tracks };
}

function parseTrack(body) {
  const raw = []; // channel/meta/sysex events, note on/off unpaired
  let pos = 0, tick = 0, status = 0, endTick = 0;
  const vlq = () => {
    let v = 0;
    for (let i = 0; i < 4; i++) {
      const b = body[pos++];
      if (b === undefined) throw new Error('truncated track');
      v = (v << 7) | (b & 0x7f);
      if (!(b & 0x80)) return v;
    }
    throw new Error('bad variable-length quantity');
  };
  while (pos < body.length) {
    tick += vlq();
    let b = body[pos];
    if (b & 0x80) {
      pos++;
      if (b < 0xf0) status = b; // running status only for channel messages
    } else {
      if (!status) throw new Error('running status without prior status');
      b = status;
    }
    if (b === 0xff) {
      const meta = body[pos++];
      const len = vlq();
      const data = body.slice(pos, pos + len);
      pos += len;
      if (meta === META.END_OF_TRACK) { endTick = tick; break; }
      raw.push(metaEvent(tick, meta, data));
    } else if (b === 0xf0 || b === 0xf7) {
      const len = vlq();
      raw.push({ tick, type: 'sysex', status: b, data: body.slice(pos, pos + len) });
      pos += len;
    } else if (b >= 0xf0) {
      continue; // system common/realtime: not valid in SMF, skip
    } else {
      const kind = b & 0xf0, ch = b & 0x0f;
      const d0 = body[pos], d1 = DATA_LEN[kind] === 2 ? body[pos + 1] : 0;
      pos += DATA_LEN[kind];
      raw.push({ tick, kind, ch, d0, d1 });
    }
  }
  endTick = Math.max(endTick, tick);
  return pairNotes(raw, endTick);
}

function metaEvent(tick, meta, data) {
  const e = { tick, type: 'meta', meta, data };
  if (meta >= 0x01 && meta <= 0x07) e.text = dec.decode(data);
  else if (meta === META.TEMPO && data.length >= 3) e.tempo = (data[0] << 16) | (data[1] << 8) | data[2];
  else if (meta === META.TIME_SIGNATURE && data.length >= 2) { e.num = data[0]; e.den = 1 << data[1]; }
  return e;
}

function pairNotes(raw, endTick) {
  const events = [];
  const open = new Map(); // ch*128+note -> [noteEvent]
  for (const r of raw) {
    if (r.type) { events.push(r); continue; }
    const { tick, kind, ch, d0, d1 } = r;
    if (kind === 0x90 && d1 > 0) {
      const n = { tick, type: 'note', channel: ch, note: d0, vel: d1, dur: 0 };
      events.push(n);
      const k = ch * 128 + d0;
      if (!open.has(k)) open.set(k, []);
      open.get(k).push(n);
    } else if (kind === 0x80 || kind === 0x90) {
      const q = open.get(ch * 128 + d0);
      if (q && q.length) { const n = q.shift(); n.dur = tick - n.tick; }
    } else if (kind === 0xb0) events.push({ tick, type: 'cc', channel: ch, controller: d0, value: d1 });
    else if (kind === 0xc0) events.push({ tick, type: 'program', channel: ch, program: d0 });
    else if (kind === 0xe0) events.push({ tick, type: 'pitchbend', channel: ch, value: d0 | (d1 << 7) });
    else if (kind === 0xd0) events.push({ tick, type: 'aftertouch', channel: ch, value: d0 });
    else if (kind === 0xa0) events.push({ tick, type: 'polytouch', channel: ch, note: d0, value: d1 });
  }
  for (const q of open.values()) for (const n of q) n.dur = Math.max(endTick, n.tick + 1) - n.tick;
  const nameEv = events.find((e) => e.type === 'meta' && e.meta === META.TRACK_NAME);
  return { name: nameEv ? nameEv.text : '', events, endTick };
}

// ---------------- writing ----------------

/**
 * Encode {format?, ppq, tracks:[{events, name?, endTick?}]} to SMF bytes.
 * A track `name` with no track-name meta in `events` gets one at tick 0.
 * Within a tick: metas, then note offs, then program/cc, then the rest.
 */
export function writeMidi(mid, { runningStatus = true } = {}) {
  const tracks = mid.tracks || [];
  const format = tracks.length > 1 ? 1 : (mid.format ?? 0);
  const chunks = [header(format, tracks.length, mid.ppq || 480)];
  for (const tr of tracks) {
    const body = encodeTrack(tr, runningStatus);
    const h = new Uint8Array(8);
    h.set([0x4d, 0x54, 0x72, 0x6b]);
    new DataView(h.buffer).setUint32(4, body.length);
    chunks.push(h, body);
  }
  return concat(chunks);
}

function header(format, ntrk, ppq) {
  const h = new Uint8Array(14);
  h.set([0x4d, 0x54, 0x68, 0x64]);
  const dv = new DataView(h.buffer);
  dv.setUint32(4, 6); dv.setUint16(8, format); dv.setUint16(10, ntrk); dv.setUint16(12, ppq);
  return h;
}

// priority within a tick (lower first)
const PRI_META = 0, PRI_OFF = 1, PRI_CTRL = 2, PRI_OTHER = 3;

function encodeTrack(tr, runningStatus) {
  const items = []; // [tick, pri, seq, bytesFn]
  let seq = 0;
  const events = tr.events || [];
  const hasName = events.some((e) => e.type === 'meta' && e.meta === META.TRACK_NAME);
  if (tr.name && !hasName) items.push([0, PRI_META, -1, ev.text(0, META.TRACK_NAME, tr.name)]);
  let end = tr.endTick || 0;
  for (const e of events) {
    const t = Math.max(0, Math.round(e.tick));
    if (e.type === 'note') {
      const d = Math.max(1, Math.round(e.dur || 1));
      items.push([t, PRI_OTHER, seq++, { ...e, tick: t, _on: true }]);
      items.push([t + d, PRI_OFF, seq++, { ...e, tick: t + d, _off: true }]);
      end = Math.max(end, t + d);
    } else {
      if (e.type === 'meta' && e.meta === META.END_OF_TRACK) { end = Math.max(end, t); continue; }
      const pri = e.type === 'meta' ? PRI_META : (e.type === 'program' || e.type === 'cc') ? PRI_CTRL : PRI_OTHER;
      items.push([t, pri, seq++, { ...e, tick: t }]);
      end = Math.max(end, t);
    }
  }
  items.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  const out = [];
  let last = 0, lastStatus = -1;
  const push = (...b) => { for (const x of b) out.push(x); };
  const pushVlq = (n) => { for (const x of vlqBytes(n)) out.push(x); };
  const pushData = (d) => { for (let i = 0; i < d.length; i++) out.push(d[i]); };
  for (const [t, , , e] of items) {
    pushVlq(t - last);
    last = t;
    if (e.type === 'meta') {
      const data = metaData(e);
      push(0xff, e.meta & 0x7f); pushVlq(data.length); pushData(data);
      lastStatus = -1;
    } else if (e.type === 'sysex') {
      push(e.status || 0xf0); pushVlq(e.data.length); pushData(e.data);
      lastStatus = -1;
    } else {
      const [st, ...data] = channelBytes(e);
      if (!(runningStatus && st === lastStatus)) out.push(st);
      for (const x of data) out.push(x & 0x7f);
      lastStatus = st;
    }
  }
  pushVlq(Math.max(0, end - last));
  push(0xff, 0x2f, 0x00);
  return Uint8Array.from(out);
}

function metaData(e) {
  if (e.data) return e.data;
  if (e.text !== undefined) return enc.encode(e.text);
  if (e.meta === META.TEMPO && e.tempo) return u24(e.tempo);
  if (e.meta === META.TIME_SIGNATURE) return Uint8Array.of(e.num || 4, Math.log2(e.den || 4) | 0, 24, 8);
  return new Uint8Array(0);
}

function channelBytes(e) {
  const ch = (e.channel || 0) & 0x0f;
  switch (e.type) {
    case 'note': return e._off ? [0x80 | ch, e.note, 0] : [0x90 | ch, e.note, Math.max(1, Math.min(127, e.vel))];
    case 'cc': return [0xb0 | ch, e.controller, e.value];
    case 'program': return [0xc0 | ch, e.program];
    case 'pitchbend': return [0xe0 | ch, e.value & 0x7f, (e.value >> 7) & 0x7f];
    case 'aftertouch': return [0xd0 | ch, e.value];
    case 'polytouch': return [0xa0 | ch, e.note, e.value];
    default: throw new Error(`cannot encode event type ${e.type}`);
  }
}

function vlqBytes(n) {
  if (n < 0) throw new Error('negative delta');
  const out = [n & 0x7f];
  n = Math.floor(n / 128);
  while (n > 0) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  return out.reverse();
}

function concat(parts) {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---------------- helpers ----------------

export function trackByName(mid, name) { return mid.tracks.find((t) => t.name === name) || null; }

export function notesOf(track) { return track.events.filter((e) => e.type === 'note'); }

/** Last tick of a track: its end-of-track or the end of its last event/note. */
export function trackEnd(track) {
  let end = track.endTick || 0;
  for (const e of track.events) end = Math.max(end, e.tick + (e.type === 'note' ? e.dur : 0));
  return end;
}

export function midiEnd(mid) { return Math.max(0, ...mid.tracks.map(trackEnd)); }

/** First time signature [num, den]; [4, 4] if none. */
export function timeSignature(mid) {
  let best = null;
  for (const tr of mid.tracks) for (const e of tr.events) {
    if (e.type === 'meta' && e.meta === META.TIME_SIGNATURE && e.num && (!best || e.tick < best.tick)) best = e;
  }
  return best ? [best.num, best.den] : [4, 4];
}

/** Tempo changes [{tick, us}] from every track. */
export function tempoChanges(mid) {
  const out = [];
  for (const tr of mid.tracks) for (const e of tr.events) {
    if (e.type === 'meta' && e.meta === META.TEMPO && e.tempo) out.push({ tick: e.tick, us: e.tempo });
  }
  return out;
}

// ---------------- tempo map ----------------

/** Tick <-> seconds for piecewise-constant tempo (FF 51). */
export class TempoMap {
  /** changes: [{tick, us}] (us = microseconds per quarter); missing tick 0 = 120 BPM. */
  constructor(ppq, changes = []) {
    this.ppq = ppq;
    const pts = new Map();
    for (const c of [...changes].sort((a, b) => a.tick - b.tick)) pts.set(c.tick, c.us);
    if (!pts.has(0)) pts.set(0, DEFAULT_TEMPO_US);
    this.ticks = [...pts.keys()].sort((a, b) => a - b);
    this.us = this.ticks.map((t) => pts.get(t));
    this.secs = [0];
    for (let i = 1; i < this.ticks.length; i++) {
      this.secs.push(this.secs[i - 1] + (this.ticks[i] - this.ticks[i - 1]) * this.us[i - 1] / 1e6 / ppq);
    }
  }

  static fromMidi(mid) { return new TempoMap(mid.ppq, tempoChanges(mid)); }

  /** Index of the segment holding `x`. */
  _idx(arr, x) { return Math.max(0, firstIndex(arr, (v) => v > x) - 1); }

  tickToSec(tick) {
    const i = this._idx(this.ticks, tick);
    return this.secs[i] + (tick - this.ticks[i]) * this.us[i] / 1e6 / this.ppq;
  }

  secToTick(sec) {
    const i = this._idx(this.secs, sec);
    return this.ticks[i] + (sec - this.secs[i]) * 1e6 * this.ppq / this.us[i];
  }

  bpmAt(tick) { return 60000000 / this.us[this._idx(this.ticks, tick)]; }

  secPerBeatAt(tick) { return 60 / this.bpmAt(tick); }

  /** [{tick, us}] change points. */
  changes() { return this.ticks.map((tick, i) => ({ tick, us: this.us[i] })); }
}

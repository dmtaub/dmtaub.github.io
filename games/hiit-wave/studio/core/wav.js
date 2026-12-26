// 16-bit PCM WAV encode/decode.

/** channels: Float32Array[] in -1..1 (clipped) -> WAV bytes. */
export function encodeWav(channels, sampleRate = 44100) {
  const nch = channels.length, n = channels[0]?.length || 0;
  const data = n * nch * 2;
  const buf = new Uint8Array(44 + data);
  const dv = new DataView(buf.buffer);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) buf[o + i] = s.charCodeAt(i); };
  str(0, 'RIFF'); dv.setUint32(4, 36 + data, true); str(8, 'WAVE');
  str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, nch, true);
  dv.setUint32(24, sampleRate, true); dv.setUint32(28, sampleRate * nch * 2, true);
  dv.setUint16(32, nch * 2, true); dv.setUint16(34, 16, true);
  str(36, 'data'); dv.setUint32(40, data, true);
  const pcm = new Int16Array(buf.buffer, 44, n * nch);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nch; c++) {
      const v = Math.max(-1, Math.min(1, channels[c][i]));
      pcm[i * nch + c] = Math.trunc(v * 32767);
    }
  }
  return buf;
}

/** WAV bytes (16-bit PCM) -> {sampleRate, channels: Float32Array[]}. */
export function decodeWav(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a WAV file');
  let pos = 12, fmt = null;
  while (pos + 8 <= b.length) {
    const id = tag(pos), len = dv.getUint32(pos + 4, true);
    if (id === 'fmt ') fmt = { nch: dv.getUint16(pos + 10, true), sr: dv.getUint32(pos + 12, true), bits: dv.getUint16(pos + 22, true) };
    else if (id === 'data') {
      if (!fmt || fmt.bits !== 16) throw new Error('only 16-bit PCM WAV');
      const n = Math.floor(len / 2 / fmt.nch);
      const channels = Array.from({ length: fmt.nch }, () => new Float32Array(n));
      for (let i = 0; i < n; i++) for (let c = 0; c < fmt.nch; c++) channels[c][i] = dv.getInt16(pos + 8 + (i * fmt.nch + c) * 2, true) / 32767;
      return { sampleRate: fmt.sr, channels };
    }
    pos += 8 + len + (len & 1);
  }
  throw new Error('no data chunk');
}

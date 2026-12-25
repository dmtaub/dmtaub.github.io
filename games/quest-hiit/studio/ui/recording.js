// Decoding recordings in the browser. One shared rule: the samples analysed at
// import are the samples stored, because decoders disagree on MP3/AAC padding.

export const RECORDING_RATE = 44100;

/** Audio file bytes -> Float32Array[] (`channels` long) at `sampleRate`. Rejects if the browser can't decode it. */
export async function decodeAudio(bytes, sampleRate = RECORDING_RATE, channels = 2) {
  const ctx = new OfflineAudioContext(1, 1, sampleRate);
  const buf = await ctx.decodeAudioData(bytes.slice().buffer);
  const src = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i));
  if (channels === 1 && src.length > 1) return [src[0].map((v, i) => (v + src[1][i]) / 2)];
  return Array.from({ length: channels }, (_, i) => (src[i] || src[0]).slice());
}

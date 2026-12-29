// The sound of a hit, one per kind of move and the same for either hand. Made
// not to be taken for the song's drums: rushes of air (noise through a moving
// band) that swell in, too fast to seem late, with no pitch that could clash with
// the song.
//
//   const x = hitSound('hook', 44100)
import { rng } from './rng.js';

export const HIT_KINDS = ['straight', 'hook', 'uppercut', 'block', 'body'];

// sweep: center of the band (Hz) from start to end, passing the middle value
// halfway; q: how narrow the band is; rise / fall: seconds to swell and to die
// away; ring: [Hz, gain] of the shield's glassy overtones.
const SHAPES = {
  straight: { sec: 0.22, sweep: [2000, 900, 450], q: 1.2, rise: 0.004, fall: 0.045 },
  hook: { sec: 0.32, sweep: [700, 2400, 800], q: 2.2, rise: 0.014, fall: 0.07 },
  uppercut: { sec: 0.32, sweep: [700, 1600, 3800], q: 2.2, rise: 0.008, fall: 0.085 },
  block: { sec: 0.4, sweep: [1800, 1300, 1000], q: 1.5, rise: 0.004, fall: 0.05, ring: [[1130, 0.1], [1790, 0.07], [2870, 0.05]] },
  body: { sec: 0.4, sweep: [350, 700, 400], q: 1.4, rise: 0.02, fall: 0.09 },
};
// Loudness of the loudest 50 ms (see loudness), alike for every kind, and a
// little over a middling moment of the shipped songs (0.06 to 0.1).
const LEVEL = 0.12;

export function hitSound(kind, sr = 44100) {
  const { sec, sweep, q, rise, fall, ring = [] } = SHAPES[kind];
  const n = Math.floor(sec * sr);
  const x = new Float32Array(n);
  const noise = rng('hit', kind);
  // Two band filters in a row: one leaves enough treble to pass for a cymbal.
  const low = [0, 0], band = [0, 0];
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const p = Math.min(1, t / (rise + fall * 2)) * 2;
    const [a, b] = p < 1 ? [sweep[0], sweep[1]] : [sweep[1], sweep[2]];
    const hz = a * (b / a) ** (p < 1 ? p : p - 1);
    // Chamberlin state variable filters, band output.
    const f = 2 * Math.sin(Math.PI * hz / sr);
    let v = noise.random() * 2 - 1;
    for (let k = 0; k < 2; k++) {
      low[k] += f * band[k];
      band[k] += f * (v - low[k] - band[k] / q);
      v = band[k];
    }
    v *= Math.sqrt(1000 / hz);  // as loud wherever the band is, so a rising one does not peak late
    for (const [r, g] of ring) v += g * Math.sin(2 * Math.PI * r * t) * Math.exp(-t / 0.09) / Math.exp(-t / fall);
    const swell = t < rise ? 0.5 - 0.5 * Math.cos(Math.PI * t / rise) : Math.exp(-(t - rise) / fall);
    x[i] = v * swell * Math.min(1, (n - 1 - i) / (0.02 * sr));
  }
  const gain = LEVEL / loudness(x, sr);
  for (let i = 0; i < n; i++) x[i] *= gain;
  return x;
}

/** RMS of the loudest 50 ms as the ear weighs it: bass counts for less. */
export function loudness(x, sr) {
  const k = 1 - Math.exp(-2 * Math.PI * 300 / sr);
  const w = Math.floor(0.05 * sr);
  let bass = 0, sum = 0, most = 0;
  const sq = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) {
    bass += k * (x[i] - bass);
    sq[i] = (x[i] - bass) ** 2;
    sum += sq[i] - (i >= w ? sq[i - w] : 0);
    most = Math.max(most, sum);
  }
  return Math.sqrt(most / w);
}

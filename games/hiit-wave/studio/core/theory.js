// Keys, scales and chords for generated backing. Pure.
const NOTE_NAMES = { C: 0, 'C#': 1, DB: 1, D: 2, 'D#': 3, EB: 3, E: 4, F: 5, 'F#': 6, GB: 6, G: 7, 'G#': 8, AB: 8, A: 9, 'A#': 10, BB: 10, B: 11 };
export const SCALES = {
  major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10], dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10], lydian: [0, 2, 4, 6, 7, 9, 11], mixolydian: [0, 2, 4, 5, 7, 9, 10],
};

export function parseKey(key = 'A minor') {
  const parts = key.replace('-', ' ').split(/\s+/);
  const root = NOTE_NAMES[parts[0].toUpperCase()] ?? 9;
  const scale = SCALES[(parts[1] || 'minor').toLowerCase()] || SCALES.minor;
  return { root, scale };
}

/** Semitones above C for a scale degree (0-based; any octave, negative too). */
export const degreePitch = (k, d) => k.root + k.scale[((d % 7) + 7) % 7] + 12 * Math.floor(d / 7);

/** Chord on a scale degree (default a triad), root placed at/above `base`. */
export function chord(k, degree, base, tones = [0, 2, 4]) {
  const notes = tones.map((o) => degreePitch(k, degree + o));
  const shift = Math.ceil((base - notes[0]) / 12) * 12;
  return notes.map((n) => n + shift);
}

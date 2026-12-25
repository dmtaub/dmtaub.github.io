// Backing styles: a whole band per style (drum kit pattern, bass line, chords,
// arpeggio, melody), written as 16-step strings. `project.style` picks one; without it
// a project gets arrange.js's plain four-part backing.
//
// Song form: every work section is built from 8-bar phrases that alternate
// verse and chorus and end on a chorus. The chorus brings the song's melody:
// one motif per song (seeded by the project, not the section), so it comes
// back in every block and, quietly, in the rests. Fills close each phrase and
// a crash opens the next. Rests drop the beat and build back up in the last bar.
//
// The drum part is a full groove: with gesture_source "drums" the hits
// are taken from it, so they land on drums the player hears.
//
// Steps are 16ths of a 4/4 bar. Drums: X accent, x hit, o ghost. Bass: R root,
// O octave up, 5 fifth, 7 seventh. Chords and melody rhythm: x. Arp: chord
// tone index 0-9. In all of them '-' holds and '.' rests.
// `level` scales everything but the drums, to keep the songs equally loud.
import { DRUM } from './gestures.js';
import { DRUM_CHANNEL, ev, namedTrack } from './midi.js';
import { rng } from './rng.js';
import { chord, degreePitch, parseKey } from './theory.js';

const STEPS = 16;
const PHRASE = 8;
// Parts and the project toggle (backing.generated) each one belongs to.
// Channels 13-15 are the last ones arrange.js gives to loops.
const PARTS = {
  bass: { toggle: 'bass', channel: 0 },
  pad: { toggle: 'pad', channel: 1 },
  arp: { toggle: 'lead', channel: 2 },
  chords: { toggle: 'pad', channel: 15 },
  melody: { toggle: 'lead', channel: 14 },
  echo: { toggle: 'lead', channel: 13 },
  drums: { toggle: 'drums', channel: DRUM_CHANNEL },
};
const VEL = { X: 112, x: 92, o: 42 };
/** Drum hits quieter than this are feel, not something to punch. */
const ONSET_MIN_VEL = 50;

// Programs: GM numbers that synth.js instrumentForProgram maps to its voices.
export const STYLES = Object.freeze({
  house: {
    programs: { bass: 38, pad: 89, arp: 11, chords: 17, melody: 81 },
    tones: [0, 2, 4, 6], swing: 0.08,
    verse: [0, 5, 3, 4], chorus: [3, 4, 0, 5],
    drums: {
      verse: [{ kick: 'x...x...x...x...', snare: '....x.......x...', hat: '..x...x...x...x.' }],
      chorus: [
        { kick: 'x...x...x...x...', snare: '....x.......x...', hat: 'o.x.o.x.o.x.o.x.', open: '..............x.' },
        { kick: 'x...x...x...x.x.', snare: '....x.......x...', hat: 'o.x.o.x.o.x.o.x.' },
      ],
    },
    bass: { verse: ['..R-..R-..R-..5-'], chorus: ['..R-..R-..O-..R-', '..R-..R-..5-..O-'] },
    chords: { verse: ['x--...x--.......'], chorus: ['x--...x--...x-..'] },
    arp: '....2...3...1...',
    melody: [['x---x---x-----x-', 'x---x-x-x-------'], ['..x---x---x---x-', 'x-----x-x-------']],
  },
  synthwave: {
    programs: { bass: 38, pad: 89, arp: 81, chords: 90, melody: 81 },
    tones: [0, 2, 4], swing: 0,
    verse: [0, 5, 2, 6], chorus: [5, 6, 0, 0],
    drums: {
      verse: [{ kick: 'x.......x.......', snare: '....X.......X...', hat: 'x.x.x.x.x.x.x.x.' }],
      chorus: [
        { kick: 'x.......x.......', snare: '....X.......X...', hat: 'x.x.x.x.x.x.x.x.' },
        { kick: 'x.....x.x.......', snare: '....X.......X...', hat: 'x.x.x.x.x.x.x...', open: '..............x.' },
      ],
    },
    bass: { verse: ['R.R.R.R.R.R.R.R.'], chorus: ['R.R.O.R.R.R.O.R.'] },
    chords: { verse: ['................'], chorus: ['x-----x---------'] },
    arp: '0.1.2.3.2.1.2.1.',
    melody: [['x-------x---x---', 'x-----------....'], ['x-----x-----x---', 'x-------x-------']],
  },
  funk: {
    programs: { bass: 38, pad: 89, arp: 28, chords: 28, melody: 17 },
    tones: [0, 2, 4, 6], swing: 0.16,
    verse: [0, 0, 3, 3], chorus: [0, 3, 0, 4],
    drums: {
      verse: [
        { kick: 'x.....x.x.......', snare: '....X..o.o..X...', hat: 'x.x.x.x.x.x.x.x.' },
        { kick: 'x.x.......x.....', snare: '....X..o....X..o', hat: 'x.x.x.x.x.x.x...', open: '..............x.' },
      ],
      chorus: [
        { kick: 'x.x...x.x.x.....', snare: '....X..o.o..X...', hat: 'x.x.x.x.x.x.x.x.' },
        { kick: 'x.x...x...x.....', snare: '....X..o....X.x.', hat: 'x.x.x.x.x.x.x.x.' },
      ],
    },
    bass: { verse: ['R--R..O.R...7.O.', 'R--R..O...5.7...'], chorus: ['R.OR..O.R.5.7.O.', 'R.OR..O.R.7.5...'] },
    chords: { verse: ['....x..x....x...'], chorus: ['..x.x..x..x.x..x'] },
    arp: '..0...2...1...3.',
    melody: [['x-x-..x---x-....', '..x-x-x-x-------'], ['x---x-x-..x-x---', 'x-x-....x-------']],
  },
  trance: {
    level: 0.92,
    programs: { bass: 38, pad: 89, arp: 28, chords: 90, melody: 90 },
    tones: [0, 2, 4], swing: 0,
    verse: [0, 0, 5, 6], chorus: [0, 5, 2, 6],
    drums: {
      verse: [{ kick: 'x...x...x...x...', snare: '....x.......x...', hat: '..x...x...x...x.' }],
      chorus: [
        { kick: 'x...x...x...x...', snare: '....x.......x...', hat: 'oo.ooo.ooo.ooo.o', open: '..x...x...x...x.' },
        { kick: 'x...x...x...x.x.', snare: '....x.......x...', hat: 'oo.ooo.ooo.ooo.o', open: '..x...x...x...x.' },
      ],
    },
    bass: { verse: ['..RR..RR..RR..RR'], chorus: ['.RRO.RRO.RRO.RRO'] },
    chords: { verse: ['................'], chorus: ['x.xx.xx.x.xx.xx.'] },
    arp: '0121301203120132',
    melody: [['x-----x-----x---', 'x-----x-x-------'], ['x---x---x-----x-', 'x-----------x---']],
  },
  techno: {
    level: 0.74,
    programs: { bass: 38, pad: 89, arp: 28, chords: 90, melody: 39 },
    tones: [0, 2, 4], swing: 0,
    verse: [0, 0, 0, 1], chorus: [0, 1, 0, 6],
    drums: {
      verse: [
        { kick: 'X...x...X...x...', snare: '....x.......x...', hat: '..x...x...x...x.' },
        { kick: 'X...x...X...x.x.', snare: '....x..o....x...', hat: '..x...x...x...x.' },
      ],
      chorus: [
        { kick: 'X...x...X...x...', snare: '....X..x....X...', hat: 'x.x.x.x.x.x.x.x.', open: '..x.......x.....' },
        { kick: 'X...x.x.X...x...', snare: '....X.......X.xx', hat: 'x.x.x.x.x.x.x.x.', open: '..x.......x.....' },
      ],
    },
    bass: { verse: ['R.RR.RO.R.RR.R7.'], chorus: ['RRO.RR7.RRO.R5O.', 'RRO.RR7.RRO.O.7.'] },
    chords: { verse: ['................', '......x.........'], chorus: ['x..x..x.........', 'x..x..x...x.....'] },
    arp: '0.2.1.3.0.2.3.1.',
    melody: [['x--x--x---x-x---', 'x--x--x-........'], ['x-x---x-x---x---', 'x-x---x-----....']],
  },
  halftime: {
    level: 0.8,
    programs: { bass: 39, pad: 89, arp: 11, chords: 90, melody: 81 },
    tones: [0, 2, 4], swing: 0,
    verse: [0, 0, 5, 5], chorus: [0, 5, 3, 4],
    drums: {
      verse: [
        { kick: 'X.....x...x.....', snare: '........X.......', hat: 'x.x.x.x.x.x.x.x.' },
        { kick: 'X.....x.....x...', snare: '........X.....x.', hat: 'x.x.x.x.x.xxx.x.' },
      ],
      chorus: [
        { kick: 'X...x.x...x.x...', snare: '........X.......', hat: 'x.x.x.x.x.x.x.x.', open: '..x.........x...' },
        { kick: 'X..x..x...x.x.x.', snare: '....x...X.......', hat: 'x.xxx.x.x.x.x.xx' },
      ],
    },
    bass: { verse: ['R-----R---R-----', 'R-----O-....7---'], chorus: ['R--R--O---R-7-O-', 'R--R--O-R-R-5-7-'] },
    chords: { verse: ['................'], chorus: ['x-----x---......', 'x-----x---x-x---'] },
    arp: '0...2...3...2...',
    melody: [['x-----x-----x---', 'x-------x---x---'], ['x---x-----x-----', 'x-----x---------']],
  },
});
export const STYLE_NAMES = Object.freeze(Object.keys(STYLES));

const DRUM_ROWS = { kick: DRUM.KICK, snare: DRUM.SNARE, hat: DRUM.HAT_CLOSED, open: DRUM.HAT_OPEN };
// How loud each drum sits in the mix (the kick and snare carry the hits).
const DRUM_LEVEL = { kick: 1, snare: 0.92, hat: 0.68, open: 0.66 };
// Warmup and cooldown: always a kick on 1 and 3, which is what the ease-in uses.
const LIGHT = { kick: 'x.......x.......', hat: '....x.......x...' };
// The end of a phrase, from beat 3. It stops before the last 8th, so the
// crash on the next downbeat has room to be blocked.
const FILLS = [
  [[8, DRUM.TOM_HIGH], [10, DRUM.TOM_HIGH], [12, DRUM.TOM_MID], [13, DRUM.TOM_LOW]],
  [[8, DRUM.SNARE], [10, DRUM.TOM_HIGH], [11, DRUM.TOM_MID], [12, DRUM.TOM_LOW]],
  [[8, DRUM.TOM_HIGH], [9, DRUM.SNARE], [10, DRUM.TOM_MID], [12, DRUM.TOM_LOW]],
];

/** [{step, len, ch}] for a 16-step string: '-' extends the note before it. */
export function parseSteps(row) {
  const out = [];
  for (let i = 0; i < row.length; i++) {
    const ch = row[i];
    if (ch === '-') { if (out.length && out.at(-1).step + out.at(-1).len === i) out.at(-1).len++; }
    else if (ch !== '.') out.push({ step: i, len: 1, ch });
  }
  return out;
}

/** What a phrase of `section` plays: which patterns and which layers. */
function phraseRole(section, index, count) {
  if (section.kind !== 'work') return { form: 'light', melody: section.kind === 'cooldown' && index % 2 === 0, arp: index > 0 };
  const chorus = index === count - 1 || index % 2 === 1;
  return { form: chorus ? 'chorus' : 'verse', melody: chorus, arp: chorus || index > 0 || (section.intensity ?? 0.5) > 0.7 };
}

/** The song's motif: two bars of rhythm + scale-step moves. Same all song long. */
function makeMotif(style, r) {
  const rows = r.choice(style.melody);
  let at = 0;
  return rows.map((row) => parseSteps(row).map((n) => {
    at = Math.max(-3, Math.min(5, at + r.choice([-2, -1, -1, 0, 1, 1, 2, 3])));
    return { ...n, at };
  }));
}

/** Nearest degree to `d` that belongs to the chord on `root`. */
function chordDegree(d, root) {
  for (const off of [0, -1, 1, -2, 2]) if ([0, 2, 4].includes((((d + off - root) % 7) + 7) % 7)) return d + off;
  return d;
}

/**
 * Backing tracks for a styled project: [{name, role, events}], like
 * arrange.js generatedParts, for the parts each section asks for.
 */
export function styledParts(project, sectionsTicks, ppq, bpb, defaultParts) {
  const style = STYLES[project.style];
  const key = parseKey(project.key);
  const id = project.meta?.id || '';
  const bar = ppq * bpb;
  const stepTicks = ppq / 4;
  const steps = Math.min(STEPS, bpb * 4);
  const seed = project.seed ?? 0;
  const motif = makeMotif(style, rng(seed, id, 'motif'));
  // The melody sits in the octave above the chords, whatever the key.
  const top = 7 * Math.round((74 - key.root) / 12);
  const notes = Object.fromEntries(Object.keys(PARTS).map((p) => [p, []]));
  const at = (t0, step) => t0 + step * stepTicks + (step % 2 ? style.swing * stepTicks : 0);

  project.sections.forEach((s, si) => {
    const want = new Set(s.backing?.generated ?? defaultParts);
    const on = (part) => want.has(PARTS[part].toggle);
    const add = (part, tick, len, note, vel) => {
      if (part !== 'drums') vel *= style.level ?? 1;
      if (on(part)) notes[part].push(ev.note(Math.round(tick), PARTS[part].channel, note, Math.max(1, Math.min(127, Math.round(vel))), Math.round(len)));
    };
    const r = rng(seed, id, 'style', si);
    const inten = s.intensity ?? 0.5;
    const rest = s.kind === 'rest';
    const count = Math.ceil(s.bars / PHRASE);
    // Lines get louder with intensity, the drums less so.
    const loud = 0.8 + 0.25 * inten;

    const melodyBar = (t0, b, deg, last, gain) => {
      const line = motif[b % 2];
      line.forEach((n, i) => {
        if (n.step >= steps) return;
        const ending = last && i === line.length - 1;
        const strong = n.step % 8 === 0 || ending;
        const d = ending ? chordDegree(n.at, 0) : strong ? chordDegree(n.at, deg) : n.at;
        const pitch = degreePitch(key, d + top);
        const vel = (strong ? 84 : 74) * gain;
        const len = n.len * stepTicks - 20;
        add('melody', at(t0, n.step), len, pitch, vel);
        for (const [delay, level] of [[3, 0.42], [6, 0.2]]) add('echo', at(t0, n.step) + delay * stepTicks, Math.min(len, 2 * stepTicks), pitch, vel * level);
      });
    };

    for (let b = 0; b < s.bars; b++) {
      const t0 = sectionsTicks[si].start + b * bar;
      const phrase = Math.floor(b / PHRASE);
      const role = phraseRole(s, phrase, count);
      const lastBar = b === s.bars - 1;
      const phraseEnd = lastBar || b % PHRASE === PHRASE - 1;
      const prog = role.form === 'chorus' || rest ? style.chorus : style.verse;
      // Rests move at half speed; the song ends at home.
      const deg = s.kind === 'cooldown' && lastBar ? 0 : prog[(rest ? Math.floor(b / 2) : b) % prog.length];
      const tones = chord(key, deg, 52, style.tones);
      const [bassRoot, bass5, bass7] = chord(key, deg, 33, [0, 4, 6]);

      if (role.form === 'light') {
        if (!rest || b % 2 === 0) for (const n of tones) add('pad', t0, (rest ? Math.min(2, s.bars - b) : 1) * bar - 20, n, 58);
        // A warmup starts on drums and pads; the bass joins after 4 bars.
        if (s.kind !== 'warmup' || b >= 4) {
          if (rest) add('bass', t0, bar - 60, bassRoot, 66);
          else for (const st of [0, 8]) add('bass', at(t0, st), ppq * 2 - 60, bassRoot, 76);
        }
        if (role.melody && !lastBar) melodyBar(t0, b, deg, false, 0.72);
        if (rest && b % 4 < 2) melodyBar(t0, b, deg, false, 0.5);
        if (role.arp && !rest) for (const st of [0, 4, 8, 12]) add('arp', at(t0, st), ppq - 30, tones[(st / 4) % tones.length] + 12, 56);
        if (rest) {
          for (const st of [0, 8]) add('drums', at(t0, st), ppq / 8, DRUM.RIDE, 40);
          // the way back in: a snare build
          if (lastBar) for (let st = 0; st < steps; st += 2) add('drums', at(t0, st), ppq / 8, DRUM.SNARE, 34 + st * 4);
        } else {
          for (const [row, line] of Object.entries(LIGHT)) {
            for (const n of parseSteps(line)) if (n.step < steps) add('drums', at(t0, n.step), ppq / 8, DRUM_ROWS[row], VEL[n.ch] * DRUM_LEVEL[row] * 0.85);
          }
        }
        if (b === 0 && si > 0) add('drums', t0, ppq, DRUM.CRASH, 76);
        continue;
      }

      const pick = (list) => list[b % list.length];
      for (const n of tones) add('pad', t0, bar - 20, n, 44 + 10 * inten);
      for (const n of parseSteps(pick(style.bass[role.form]))) {
        if (n.step >= steps) continue;
        const pitch = { R: bassRoot, O: bassRoot + 12, 5: bass5, 7: bass7 }[n.ch];
        add('bass', at(t0, n.step), n.len * stepTicks - 24, pitch, (n.step % 4 ? 80 : 90) * loud);
      }
      for (const n of parseSteps(pick(style.chords[role.form]))) {
        if (n.step >= steps) continue;
        for (const t of tones) add('chords', at(t0, n.step), n.len * stepTicks - 24, t + 12, (n.step % 4 ? 62 : 72) * loud);
      }
      if (role.arp) for (const n of parseSteps(style.arp)) {
        if (n.step >= steps) continue;
        const i = Number(n.ch);
        add('arp', at(t0, n.step), n.len * stepTicks - 20, tones[i % tones.length] + 12 * (1 + Math.floor(i / tones.length)), (n.step % 4 ? 54 : 64) * loud);
      }
      if (role.melody) melodyBar(t0, b, deg, phraseEnd, loud);

      const fill = phraseEnd ? r.choice(FILLS) : null;
      if (b % PHRASE === 0 || (role.form === 'chorus' && b % 4 === 0)) add('drums', t0, ppq, DRUM.CRASH, b % PHRASE === 0 ? 100 : 84);
      for (const [row, line] of Object.entries(pick(style.drums[role.form]))) {
        for (const n of parseSteps(line)) {
          if (n.step >= steps || (fill && n.step >= 8 && row !== 'kick') || (fill && n.step > 12)) continue;
          add('drums', at(t0, n.step), ppq / 8, DRUM_ROWS[row], VEL[n.ch] * DRUM_LEVEL[row]);
        }
      }
      if (fill) for (const [st, note] of fill) if (st < steps) add('drums', at(t0, st), ppq / 8, note, 96);
    }
  });

  const end = sectionsTicks.at(-1).end;
  const out = [];
  for (const [part, { channel, toggle }] of Object.entries(PARTS)) {
    if (!notes[part].length) continue;
    const program = style.programs[part === 'echo' ? 'melody' : part];
    const events = noOverlap(notes[part]).filter((e) => e.tick < end);
    if (program !== undefined) events.unshift(ev.program(0, channel, program));
    out.push({ ...namedTrack(part, events), role: toggle });
  }
  return out;
}

/** Cut a note short where the same pitch starts again (MIDI can't hold both). */
function noOverlap(events) {
  events.sort((a, b) => a.tick - b.tick || a.note - b.note);
  const last = new Map();
  const out = [];
  for (const e of events) {
    const p = last.get(e.note);
    if (p && p.tick === e.tick) continue;
    if (p && p.tick + p.dur > e.tick) p.dur = e.tick - p.tick;
    last.set(e.note, e);
    out.push(e);
  }
  return out;
}

/** The hits a drum part offers in [start, end): {tick, note, vel}, ghosts left out. */
export function drumPartOnsets(tracks, start, end) {
  const out = [];
  for (const tr of tracks) if (tr.role === 'drums') for (const e of tr.events) {
    if (e.type === 'note' && e.vel >= ONSET_MIN_VEL && e.tick >= start && e.tick < end) out.push({ tick: e.tick, note: e.note, vel: e.vel });
  }
  return out;
}

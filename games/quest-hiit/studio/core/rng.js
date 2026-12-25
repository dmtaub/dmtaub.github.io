// Deterministic seeded PRNG (xmur3 string hash -> mulberry32). Same parts,
// same sequence, in every JS engine.

function xmur3(str) {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^= h >>> 16) >>> 0;
}

/** rng("1201", "pulse", "gest", 3) -> {random(), choice(arr), int(n)} */
export function rng(...parts) {
  let a = xmur3(parts.map(String).join(':'));
  const random = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    random,
    int: (n) => Math.floor(random() * n),
    choice: (arr) => arr[Math.floor(random() * arr.length)],
  };
}

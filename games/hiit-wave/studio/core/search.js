// Binary search over sorted lists.

/** First index whose item passes `test` (false for a prefix, then true), or the list's length. */
export function firstIndex(list, test) {
  let lo = 0, hi = list.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (test(list[m])) hi = m; else lo = m + 1; }
  return lo;
}

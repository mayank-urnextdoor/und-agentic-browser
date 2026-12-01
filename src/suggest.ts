/** "Did you mean" support for names (engines, commands). Internal. */

function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length]![b.length]!;
}

/** Candidates close to `name` (typos, prefixes), best first. */
export function suggest(name: string, candidates: readonly string[]): string[] {
  const n = name.toLowerCase();
  if (!n) return [];
  return candidates
    .map((c) => ({ c, d: c.startsWith(n) || n.startsWith(c) ? 0.5 : editDistance(n, c) }))
    .filter((x) => x.d <= Math.max(1, Math.floor(x.c.length / 3)))
    .sort((a, b) => a.d - b.d)
    .map((x) => x.c);
}

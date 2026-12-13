/** Scoring for document extraction (shared by unit tests and the bench suite). */

const norm = (s: string): string => s.toLowerCase().replace(/\\([|*_#[\]-])/g, "$1").replace(/\s+/g, " ").trim();
const tokens = (s: string): string[] => norm(s).match(/[\p{L}\p{N}]+(?:[.'][\p{L}\p{N}]+)*/gu) ?? [];

/** Multiset token recall of the gold spans in the extracted text (1 when nothing is gold). */
export function tokenRecall(gold: string[], extracted: string): number {
  const want = gold.flatMap(tokens);
  if (want.length === 0) return 1;
  const have = new Map<string, number>();
  for (const t of tokens(extracted)) have.set(t, (have.get(t) ?? 0) + 1);
  let hit = 0;
  for (const t of want) {
    const n = have.get(t) ?? 0;
    if (n > 0) { hit++; have.set(t, n - 1); }
  }
  return hit / want.length;
}

/** Fraction of gold spans found verbatim (whitespace/case-normalised). */
export function spanRecall(gold: string[], extracted: string): number {
  if (gold.length === 0) return 1;
  const hay = norm(extracted);
  return gold.filter((g) => hay.includes(norm(g))).length / gold.length;
}

/** True when every span appears, in the given order. */
export function inOrder(spans: string[], extracted: string): boolean {
  const hay = norm(extracted);
  let at = 0;
  for (const s of spans) {
    const i = hay.indexOf(norm(s), at);
    if (i < 0) return false;
    at = i + 1;
  }
  return true;
}

/** Cell accuracy: per gold table, the best-matching extracted table's same-position equal cells. */
export function tableCellAccuracy(gold: string[][][], got: string[][][]): { correct: number; total: number } {
  let correct = 0;
  let total = 0;
  for (const g of gold) {
    const cells = g.flat().length;
    total += cells;
    let best = 0;
    for (const t of got) {
      let c = 0;
      g.forEach((row, r) => row.forEach((cell, k) => { if (norm(t[r]?.[k] ?? "") === norm(cell)) c++; }));
      best = Math.max(best, c);
    }
    correct += best;
  }
  return { correct, total };
}

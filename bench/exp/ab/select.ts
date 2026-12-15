/**
 * Read pages for the agent-browser comparison: dev gold pages that need a browser
 * (page classes spa, challenge, listing) plus the pages the P7.6 head-to-head routed
 * to a browser read (hypercrawl_read without public=true). Pages whose gold expects
 * data success (so needle-returned is scorable) come first; order is seeded.
 */
import { seededShuffle } from "../live-run.js";
import type { ExpGold } from "../types.js";

export const BROWSER_CLASSES = ["spa", "challenge", "listing"] as const;

export type AbReadPage = ExpGold & { reason: "browser-class" | "h2h-browser-routed" };

const SCORED = new Set(["agreed", "adjudicated"]);
const expectsSuccess = (g: ExpGold) => SCORED.has(String(g.status.data ?? "")) && g.data?.expectSuccess === true;

export function selectAbReadPages(gold: readonly ExpGold[], routed: ReadonlySet<string>, opts: { n?: number; seed?: number } = {}): AbReadPage[] {
  if (gold.some((g) => g.split !== "dev")) throw new Error("selectAbReadPages: the gold holds holdout pages; this bench uses dev only");
  const n = opts.n ?? 64;
  const seed = opts.seed ?? 20261214;
  const cands: AbReadPage[] = [];
  for (const g of gold) {
    if (routed.has(g.pageId)) cands.push({ ...g, reason: "h2h-browser-routed" });
    else if ((BROWSER_CLASSES as readonly string[]).includes(g.stratum)) cands.push({ ...g, reason: "browser-class" });
  }
  const first = seededShuffle(cands.filter(expectsSuccess), seed);
  const rest = seededShuffle(cands.filter((g) => !expectsSuccess(g)), seed + 1);
  return [...first, ...rest].slice(0, n);
}

interface H2hRow {
  kind?: string;
  taskId?: string;
  calls?: Array<{ tool?: string; args?: Record<string, unknown> }>;
}

/** Page ids of h2h read tasks where hypercrawl_read was called without public=true (a browser read). */
export function browserRoutedFromH2h(rows: readonly H2hRow[]): Set<string> {
  const out = new Set<string>();
  for (const r of rows) {
    if (r.kind !== "read" || !r.taskId?.startsWith("read.")) continue;
    if ((r.calls ?? []).some((c) => c.tool === "hypercrawl_read" && c.args?.public !== true)) out.add(r.taskId.slice("read.".length));
  }
  return out;
}

/**
 * Phase 5 / S3: converter regression guard. Runs `htmlToMarkdown` over every labelled dev snapshot and
 * reports read-key-sentence recall per stratum (gold.read.key, matched with score.ts fuzzyContains),
 * plus needle-substring recall for the data task. Offline: no network, no browser. DEV gold only.
 *
 *   npx tsx bench/exp/md-recall.ts --gold <dev gold.json> [--corpus bench/corpus/raw] [--out file.json]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { htmlToMarkdown } from "@hypercrawl/core";
import { fuzzyContains, normalise } from "./score.js";
import type { ExpGold } from "./types.js";

export interface StratumRecall {
  pages: number;
  /** pages whose three key sentences are all present */
  readOk: number;
  keysTotal: number;
  keysFound: number;
  needlePages: number;
  needleFound: number;
}

export function recallByStratum(
  gold: ExpGold[],
  load: (pageId: string) => string | null,
  convert: (html: string) => string = htmlToMarkdown,
): Record<string, StratumRecall> {
  const out: Record<string, StratumRecall> = {};
  for (const g of gold) {
    const html = load(g.pageId);
    if (html === null) continue;
    const eligible = (k: "read" | "data") => (g.status[k] === "agreed" || g.status[k] === "adjudicated") && g[k] !== undefined;
    if (!eligible("read") && !(eligible("data") && g.data!.expectSuccess)) continue;
    const s = (out[g.stratum] ??= { pages: 0, readOk: 0, keysTotal: 0, keysFound: 0, needlePages: 0, needleFound: 0 });
    const md = convert(html);
    if (eligible("read")) {
      s.pages++;
      const hits = g.read!.key.filter((k) => fuzzyContains(md, k)).length;
      s.keysTotal += g.read!.key.length;
      s.keysFound += hits;
      if (hits === g.read!.key.length) s.readOk++;
    }
    if (eligible("data") && g.data!.expectSuccess) {
      s.needlePages++;
      if (normalise(md).includes(normalise(g.data!.needle))) s.needleFound++;
    }
  }
  return out;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (process.argv[1] && /md-recall\.[tj]s$/.test(process.argv[1])) {
  const goldPath = arg("gold");
  if (!goldPath) throw new Error("--gold <dev gold.json> required");
  const corpus = arg("corpus") ?? path.join("bench", "corpus", "raw");
  const gold = JSON.parse(fs.readFileSync(goldPath, "utf8")) as ExpGold[];
  if (gold.some((g) => g.split !== "dev")) throw new Error("md-recall is dev-only: gold contains non-dev pages");
  const res = recallByStratum(gold, (id) => {
    const f = path.join(corpus, `${id}.json`);
    return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as { html: string }).html : null;
  });
  const pct = (a: number, b: number) => (b === 0 ? "  -  " : `${((100 * a) / b).toFixed(1)}%`);
  console.log("stratum      pages  readOK   keyRecall  needleRecall");
  const tot: StratumRecall = { pages: 0, readOk: 0, keysTotal: 0, keysFound: 0, needlePages: 0, needleFound: 0 };
  for (const [k, v] of Object.entries(res).sort()) {
    for (const f of Object.keys(tot) as (keyof StratumRecall)[]) tot[f] += v[f];
    console.log(`${k.padEnd(12)} ${String(v.pages).padStart(5)}  ${pct(v.readOk, v.pages).padStart(7)}  ${pct(v.keysFound, v.keysTotal).padStart(9)}  ${pct(v.needleFound, v.needlePages).padStart(9)} (${v.needleFound}/${v.needlePages})`);
  }
  console.log(`${"ALL".padEnd(12)} ${String(tot.pages).padStart(5)}  ${pct(tot.readOk, tot.pages).padStart(7)}  ${pct(tot.keysFound, tot.keysTotal).padStart(9)}  ${pct(tot.needleFound, tot.needlePages).padStart(9)} (${tot.needleFound}/${tot.needlePages})`);
  const o = arg("out");
  if (o) fs.writeFileSync(o, JSON.stringify(res, null, 2));
}

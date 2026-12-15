/**
 * Dev-only evaluation of classifyPage against gold block labels.
 *
 *   npx tsx bench/exp/page-class-eval.ts --corpus <dir> --gold <dev gold.json> [--list app-shell,auth-wall]
 *
 * Uses the rendered snapshot when captured, else the plain one (as block-replay does).
 * Prints a confusion table (class x gold blocked) and a stratum breakdown. Refuses a holdout gold.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { classifyPage, looksBlocked } from "../../packages/core/src/index.js";

const args = process.argv.slice(2);
const arg = (n: string): string | undefined => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const corpus = resolve(arg("--corpus") ?? "");
const goldPath = resolve(arg("--gold") ?? "");
if (!arg("--corpus") || !arg("--gold")) throw new Error("usage: page-class-eval.ts --corpus <dir> --gold <gold.json> [--list a,b]");
if (/holdout/i.test(goldPath) && process.env.HYPERCRAWL_EXP_HOLDOUT !== "1") throw new Error("holdout is sealed");
const listClasses = new Set((arg("--list") ?? "").split(",").filter(Boolean));

const j = JSON.parse(readFileSync(goldPath, "utf8"));
const gold: Array<{ pageId: string; url: string; stratum: string; status: { block: string }; block?: { blocked: boolean } }> = Array.isArray(j) ? j : j.pages;
const table = new Map<string, { blocked: number; ok: number }>();
const byStratum = new Map<string, Map<string, number>>();
let botVsLooks = 0;
const listed: string[] = [];
for (const g of gold) {
  if (!(g.status.block === "agreed" || g.status.block === "adjudicated") || !g.block) continue;
  let raw: { status: number; html: string; rendered?: { status?: number; html: string } };
  try { raw = JSON.parse(readFileSync(join(corpus, "raw", `${g.pageId}.json`), "utf8")); } catch { continue; }
  const html = raw.rendered ? raw.rendered.html : raw.html;
  const status = raw.rendered ? (raw.rendered.status ?? raw.status) : raw.status;
  const c = classifyPage(html, status, { rendered: Boolean(raw.rendered), url: g.url });
  const row = table.get(c.class) ?? { blocked: 0, ok: 0 };
  if (g.block.blocked) row.blocked++; else row.ok++;
  table.set(c.class, row);
  const st = byStratum.get(g.stratum) ?? new Map();
  st.set(c.class, (st.get(c.class) ?? 0) + 1);
  byStratum.set(g.stratum, st);
  if ((c.class === "bot-block") !== looksBlocked(html, status) && c.class === "bot-block") botVsLooks++;
  if (listClasses.has(c.class) || (listClasses.has("missed") && c.class === "content" && g.block.blocked)) listed.push(`${c.class}\t${g.stratum}\tgold=${g.block.blocked ? "blocked" : "ok"}\t${g.pageId}\t${c.reasons.join(",")}`);
}
console.log("class\tgold-blocked\tgold-ok");
for (const [k, v] of [...table].sort()) console.log(`${k}\t${v.blocked}\t${v.ok}`);
console.log(`\nbot-block where looksBlocked is false: ${botVsLooks}`);
console.log("\nstratum x class");
for (const [s, m] of [...byStratum].sort()) console.log(`${s}\t${[...m].sort().map(([k, n]) => `${k}=${n}`).join(" ")}`);
if (listed.length) console.log(`\n${listed.join("\n")}`);

/**
 * Offline block-detection replay (Phase 5 dev finding).
 *
 * Gold `blocked` describes the captured snapshot (honest bench UA). In live rounds an arm
 * fetches as a different client and can legitimately get content where the capture was
 * blocked, so live block calls are not comparable to snapshot gold. Here each checkout's
 * own `looksBlocked(html, status)` runs on exactly the snapshot the label was written
 * from (rendered html when captured, else plain), producing ArmResult rows (round 0)
 * that analyze.ts scores with `--tasks block`.
 *
 *   npx tsx bench/exp/block-replay.ts --corpus <dir> --gold <gold.json> --out <dir>
 *     [--arm-a-root <checkout>]   (default EXP_ARM_A_ROOT or ~/Stash/hypercrawl-exp/arm-a-main)
 *
 * Each arm runs in a child process with its own checkout's tsx and core module.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ArmName, ArmResult, ExpGold } from "./types.js";

export interface ReplayRaw {
  status: number;
  html: string;
  rendered?: { status?: number; html: string };
}

export function replayRows(
  gold: ExpGold[],
  loadRaw: (pageId: string) => ReplayRaw | null,
  looksBlocked: (html: string, status?: number) => boolean,
  arm: ArmName,
): ArmResult[] {
  const out: ArmResult[] = [];
  for (const g of gold) {
    const st = g.status.block;
    if (!(st === "agreed" || st === "adjudicated") || !g.block) continue;
    const raw = loadRaw(g.pageId);
    if (!raw) continue;
    const html = raw.rendered ? raw.rendered.html : raw.html;
    const status = raw.rendered ? (raw.rendered.status ?? raw.status) : raw.status;
    const row: ArmResult = {
      arm,
      round: 0,
      pageId: g.pageId,
      url: g.url,
      startedAt: new Date(0).toISOString(),
      blocked: null,
      markdown: null,
      data: null,
      fields: null,
      latencyMs: 0,
      browserSeconds: 0,
      bytesFetched: html.length,
      path: ["replay:snapshot"],
    };
    try {
      row.blocked = looksBlocked(html, status);
    } catch (e) {
      row.error = e instanceof Error ? e.message : String(e);
    }
    out.push(row);
  }
  return out;
}

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function loadGoldFile(p: string): ExpGold[] {
  const j = JSON.parse(readFileSync(p, "utf8"));
  return Array.isArray(j) ? j : j.pages;
}

/** Child mode: --worker <core escalate.ts> <corpus> <gold> <arm>; prints JSONL rows. */
async function worker(args: string[]): Promise<void> {
  const [corePath, corpus, goldPath, arm] = args;
  const core = (await import(corePath!)) as { looksBlocked: (h: string, s?: number) => boolean };
  const gold = loadGoldFile(goldPath!);
  const rows = replayRows(gold, (id) => {
    try {
      return JSON.parse(readFileSync(join(corpus!, "raw", `${id}.json`), "utf8")) as ReplayRaw;
    } catch {
      return null;
    }
  }, core.looksBlocked, arm as ArmName);
  process.stdout.write(rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function main(args: string[]): void {
  const corpus = resolve(arg(args, "--corpus") ?? "");
  const goldPath = resolve(arg(args, "--gold") ?? "");
  const outDir = resolve(arg(args, "--out") ?? "");
  if (!arg(args, "--corpus") || !arg(args, "--gold") || !arg(args, "--out")) throw new Error("usage: block-replay.ts --corpus <dir> --gold <gold.json> --out <dir> [--arm-a-root <dir>]");
  const here = fileURLToPath(import.meta.url);
  const bRoot = resolve(dirname(here), "..", "..");
  const aRoot = resolve(arg(args, "--arm-a-root") ?? process.env.EXP_ARM_A_ROOT ?? join(homedir(), "Stash", "hypercrawl-exp", "arm-a-main"));
  const lines: string[] = [];
  for (const [arm, root] of [["A-main", aRoot], ["B-branch", bRoot]] as const) {
    const r = spawnSync(join(root, "node_modules", ".bin", "tsx"), [here, "--worker", join(root, "packages", "core", "src", "escalate.ts"), corpus, goldPath, arm], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      env: { ...process.env, HYPERCRAWL_BLOCK_DETECTION: "" },
    });
    if (r.status !== 0) throw new Error(`${arm} replay failed: ${r.stderr}`);
    lines.push(...r.stdout.split("\n").filter(Boolean));
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "round-0.jsonl"), lines.join("\n") + "\n");
  writeFileSync(join(outDir, "round-0.meta.json"), JSON.stringify({ round: 0, mode: "offline-block-replay", corpus, armARoot: aRoot, armBRoot: bRoot, rows: lines.length }, null, 2) + "\n");
  process.stdout.write(`block replay: ${lines.length} rows -> ${outDir}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === "--worker") void worker(args.slice(1));
  else main(args);
}

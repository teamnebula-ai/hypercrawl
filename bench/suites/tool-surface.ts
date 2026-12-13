/**
 * Suite 7 — tool-surface. How much of a model's context the MCP tool list costs.
 *
 * Builds the server in-process (no network, browser or database) and reads
 * tools/list with the default HYPERCRAWL_TOOLSETS and with `all`.
 *
 * | Metric | Definition |
 * | --- | --- |
 * | defaultToolCount | tools listed with HYPERCRAWL_TOOLSETS unset (target <= 12) |
 * | defaultListBytes | JSON.stringify({tools}) of that list |
 * | defaultBytesRatio | defaultListBytes / the Phase 1 `all` list size (target <= 0.30) |
 * | allToolCount | tools listed with `all` (must not drop below the Phase 1 count) |
 * | allListBytes | JSON.stringify({tools}) of the `all` list (informational) |
 * | phase1Missing | Phase 1 tool names absent from `all` (with HYPERCRAWL_EVALUATE=1) — must be 0 |
 * | targetsMet | 1 when count <= 12 and ratio <= 0.30, else 0 |
 */
import * as path from "node:path";
import { listToolSurface } from "../adapters.js";
import type { SuiteResult } from "../lib/types.js";
import { BENCH_DIR, readJson, round } from "../lib/util.js";

/**
 * tools/list size with every tool listed, measured at the Phase 1 baseline
 * (64b9d11, before toolsets) with this suite's adapter: run tools wired,
 * HYPERCRAWL_EVALUATE unset. 66 tools.
 */
export const PHASE1_ALL_LIST_BYTES = 46446;
export const PHASE1_TOOL_COUNT = 66;
export const TARGET_DEFAULT_COUNT = 12;
export const TARGET_DEFAULT_RATIO = 0.3;

export async function runToolSurface(): Promise<SuiteResult> {
  const t0 = performance.now();
  const phase1 = readJson<{ names: string[] }>(
    path.join(BENCH_DIR, "..", "packages", "mcp-server", "src", "phase1-tool-names.json"),
  ).names;
  const def = await listToolSurface(undefined);
  const all = await listToolSurface("all");
  const allWithEvaluate = await listToolSurface("all", { evaluate: true });
  const listedAll = new Set(allWithEvaluate.tools.map((t) => t.name));
  const missing = phase1.filter((n) => !listedAll.has(n));
  const ratio = round(def.listBytes / PHASE1_ALL_LIST_BYTES, 4);
  const metrics = {
    defaultToolCount: def.tools.length,
    defaultListBytes: def.listBytes,
    defaultBytesRatio: ratio,
    allToolCount: all.tools.length,
    allListBytes: all.listBytes,
    phase1ToolCount: PHASE1_TOOL_COUNT,
    phase1AllListBytes: PHASE1_ALL_LIST_BYTES,
    phase1Missing: missing.length,
    targetsMet: def.tools.length <= TARGET_DEFAULT_COUNT && ratio <= TARGET_DEFAULT_RATIO ? 1 : 0,
  };
  const cases: SuiteResult["cases"] = [
    ...def.tools.map((t) => ({ id: `default/${t.name}`, bytes: t.bytes })),
    ...missing.map((n) => ({ id: `missing/${n}`, error: "Phase 1 tool not listed under HYPERCRAWL_TOOLSETS=all" })),
  ];
  return { name: "tool-surface", metrics, cases, durationMs: Math.round(performance.now() - t0) };
}

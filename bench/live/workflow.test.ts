/**
 * The scheduled live benchmark workflow (.github/workflows/live-bench.yml). Checked
 * as text: no YAML dependency, and the properties that matter are line-level.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { BENCH_DIR } from "../lib/util.js";

const WF = path.resolve(BENCH_DIR, "..", ".github", "workflows", "live-bench.yml");

describe("weekly live benchmark workflow", () => {
  const text = fs.existsSync(WF) ? fs.readFileSync(WF, "utf8") : "";

  it("exists and runs weekly on a cron schedule and on demand", () => {
    expect(text).not.toBe("");
    expect(text).toMatch(/^\s*workflow_dispatch:/m);
    expect(text).toMatch(/^\s*schedule:/m);
    const cron = text.match(/cron:\s*["']([^"']+)["']/)?.[1];
    expect(cron).toBeDefined();
    const f = cron!.trim().split(/\s+/);
    expect(f).toHaveLength(5);
    // weekly: a fixed minute and hour, any day of month / month, one day of the week
    expect(f[0]).toMatch(/^\d+$/);
    expect(f[1]).toMatch(/^\d+$/);
    expect(f[2]).toBe("*");
    expect(f[3]).toBe("*");
    expect(f[4]).toMatch(/^[0-6]$/);
  });

  it("is read-only and never runs on pull requests", () => {
    expect(text).toMatch(/permissions:\s*\n\s*contents:\s*read/);
    expect(text).not.toMatch(/^\s*pull_request/m);
    expect(text).not.toMatch(/contents:\s*write/);
  });

  it("runs the live smoke suite and generates the results page from the bench output", () => {
    expect(text).toMatch(/BENCH_LIVE:\s*["']?1["']?/);
    expect(text).toMatch(/npm run bench -- .*--suite live-smoke/);
    expect(text).toMatch(/npm run bench:report -- .*--out /);
    // the committed docs/benchmark.md is not rewritten by the scheduled run
    expect(text).toMatch(/bench:report -- .*--md (?!docs\/)/);
  });

  it("uploads the page and the raw results as an artifact", () => {
    expect(text).toMatch(/uses:\s*actions\/upload-artifact@/);
    expect(text).toMatch(/bench\/report\/out/);
  });

  it("skips the corpus suite gracefully when the corpus is absent", () => {
    expect(text).toMatch(/corpus/i);
    expect(text).toMatch(/GITHUB_OUTPUT/);
    expect(text).toMatch(/::notice::.*corpus/i);
  });

  it("needs no secrets except an optional LLM key for the LLM-extraction part", () => {
    const secrets = [...text.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]);
    for (const s of secrets) expect(["ANTHROPIC_API_KEY"]).toContain(s);
  });
});

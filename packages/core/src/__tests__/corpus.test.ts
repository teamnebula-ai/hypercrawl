import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Offline corpus contract for GitHub #230.
 * The live nightly run hits these URLs on a production host; PR CI only validates
 * the frozen shape so domain drift is a deliberate diff.
 */
const corpusPath = join(dirname(fileURLToPath(import.meta.url)), "corpus.json");

describe("issue #230 crawl corpus (frozen offline)", () => {
  const raw = JSON.parse(readFileSync(corpusPath, "utf8")) as {
    version: number;
    issue: number;
    entries: Array<{
      domain: string;
      url: string;
      why_chosen: string;
      rendered: "static" | "js";
      expect_fields: string[];
    }>;
    sample_search_queries: string[];
  };

  it("freezes exactly 20 domains including the three known baselines", () => {
    expect(raw.issue).toBe(230);
    expect(raw.entries).toHaveLength(20);
    const domains = raw.entries.map((e) => e.domain);
    expect(domains).toEqual(expect.arrayContaining([
      "caterpillar.com",
      "lincolnelectric.com",
      "prospeo.io",
    ]));
    expect(new Set(domains).size).toBe(20);
  });

  it("records JS vs static and keeps at least 5 JS-rendered targets", () => {
    for (const e of raw.entries) {
      expect(["static", "js"]).toContain(e.rendered);
      expect(e.url).toMatch(/^https:\/\//);
      expect(e.why_chosen.length).toBeGreaterThan(5);
      expect(e.expect_fields.length).toBeGreaterThan(0);
    }
    expect(raw.entries.filter((e) => e.rendered === "js").length).toBeGreaterThanOrEqual(5);
  });

  it("commits five sample search queries for AC6", () => {
    expect(raw.sample_search_queries).toHaveLength(5);
  });
});

import { describe, expect, it } from "vitest";
import { runDataIntent } from "../adapters.js";
import { loadDataIntentFixtures } from "../lib/fixtures.js";
import { runDataIntentSuite } from "./data-intent.js";
import { GATED } from "../metrics.js";

// Real-page regressions (Phase 4 R1): scrubbed, trimmed copies of live-corpus pages
// whose data sits in embedded JSON, plus guards that keep irrelevant JSON out.
const fixtures = loadDataIntentFixtures().filter((f) => f.id.startsWith("embedded-"));

describe("data intent on embedded-JSON real-page shapes", () => {
  it("has the embedded-JSON fixtures", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(11);
  });

  for (const f of fixtures) {
    it(`${f.id}: ${f.gold.success ? "succeeds with the relevant record" : "does not claim success"}`, async () => {
      const r = await runDataIntent({ url: f.url, html: f.html, needle: f.needle });
      expect(r.success).toBe(f.gold.success);
      if (f.gold.success) {
        const blob = JSON.stringify(r.data);
        for (const m of f.gold.relevant) expect(blob).toContain(m);
      }
    });
  }

  it("the data-intent suite reports and gates an embedded-JSON slice", async () => {
    const s = await runDataIntentSuite();
    expect(s.metrics["embeddedJson.fixtures"]).toBe(fixtures.length);
    expect(s.metrics["embeddedJson.verdictCorrectRate"]).toBe(1);
    expect(s.metrics["embeddedJson.irrelevantSuccess"]).toBe(0);
    const gated = GATED.filter((g) => g.suite === "data-intent").map((g) => g.key);
    expect(gated).toContain("embeddedJson.verdictCorrectRate");
    expect(gated).toContain("embeddedJson.irrelevantSuccess");
  });
});

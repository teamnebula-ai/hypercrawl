/**
 * run-handlers tests — the executor's per-kind crawl logic. Pure over injected
 * fetchHtml / runAcquire, so no network or browser: verify markdown conversion,
 * record normalization, and that a blocked acquire fails loudly (so the run is
 * retried/failed rather than landing an empty dataset).
 */

import { describe, it, expect } from "vitest";
import { buildRunHandlers } from "./run-handlers.js";

describe("buildRunHandlers", () => {
  it("crawl fetches a URL and lands one markdown item", async () => {
    const handlers = buildRunHandlers({
      fetchHtml: async () => "<h1>Hello</h1><p>World</p>",
      runAcquire: async () => {
        throw new Error("unused");
      },
    });
    const result = await handlers.crawl!({ url: "https://x.test/" }, { tenantId: "t", runId: "r" });
    expect(result.items).toHaveLength(1);
    const item = result.items[0] as { url: string; markdown: string };
    expect(item.url).toBe("https://x.test/");
    expect(item.markdown).toContain("Hello");
    expect(item.markdown).toContain("World");
  });

  it("acquire lands each structured record as an item with the run's cost", async () => {
    const handlers = buildRunHandlers({
      fetchHtml: async () => "",
      runAcquire: async () => ({
        data: [{ a: 1 }, { a: 2 }],
        tier: 0,
        costUsd: 0.03,
        slotSeconds: 0,
        blocked: false,
        via: "hydration",
        attempts: [],
      }),
    });
    const result = await handlers.acquire!({ url: "https://x/" }, { tenantId: "t", runId: "r" });
    expect(result.items).toEqual([{ a: 1 }, { a: 2 }]);
    expect(result.costUsd).toBeCloseTo(0.03);
  });

  it("acquire wraps a single non-array payload as one item", async () => {
    const handlers = buildRunHandlers({
      fetchHtml: async () => "",
      runAcquire: async () => ({
        data: { only: true },
        tier: 0,
        costUsd: 0,
        slotSeconds: 0,
        blocked: false,
        via: "hydration",
        attempts: [],
      }),
    });
    const result = await handlers.acquire!({ url: "https://x/" }, { tenantId: "t", runId: "r" });
    expect(result.items).toEqual([{ only: true }]);
  });

  it("acquire fails loudly when blocked (no silent empty dataset)", async () => {
    const handlers = buildRunHandlers({
      fetchHtml: async () => "",
      runAcquire: async () => ({
        tier: 6,
        costUsd: 0.1,
        slotSeconds: 0,
        blocked: true,
        reason: "authwall",
        via: "none",
        attempts: [],
      }),
    });
    await expect(
      handlers.acquire!({ url: "https://x/" }, { tenantId: "t", runId: "r" })
    ).rejects.toThrow(/authwall/);
  });

  it("crawl requires a url in its input", async () => {
    const handlers = buildRunHandlers({
      fetchHtml: async () => "",
      runAcquire: async () => {
        throw new Error("unused");
      },
    });
    await expect(
      handlers.crawl!({}, { tenantId: "t", runId: "r" })
    ).rejects.toThrow(/url/i);
  });
});

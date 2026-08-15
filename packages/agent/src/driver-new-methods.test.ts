import { describe, it, expect, vi } from "vitest";
import { createDriver } from "./driver.js";
import type { DriverPage } from "@hypercrawl/core";

function fakePage(overrides: Partial<DriverPage> = {}): DriverPage {
  return {
    url: () => "https://example.com/",
    title: async () => "T",
    content: async () => "<html></html>",
    goto: async () => {},
    evaluate: vi.fn(async () => true as never),
    resolve: async () => null,
    ...overrides,
  } as unknown as DriverPage;
}

describe("PageDriver.select", () => {
  it("sets the value and reports success", async () => {
    const evaluate = vi.fn(async () => true as never);
    const d = createDriver(fakePage({ evaluate }));
    const r = await d.select({ selector: "#country", value: "US" });
    expect(r.ok).toBe(true);
    expect(evaluate).toHaveBeenCalledWith(expect.any(String), {
      selector: "#country",
      value: "US",
    });
  });

  it("reports failure when the element is not found", async () => {
    const d = createDriver(fakePage({ evaluate: vi.fn(async () => false as never) }));
    const r = await d.select({ selector: "#missing", value: "US" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("#missing");
  });
});

describe("PageDriver.listTabs", () => {
  it("reports one tab for a fresh driver, marked active", async () => {
    const d = createDriver(fakePage());
    expect(await d.listTabs()).toEqual([
      { index: 0, url: "https://example.com/", active: true },
    ]);
  });
});

describe("PageDriver.closeTab", () => {
  it("refuses to close the last remaining tab", async () => {
    const d = createDriver(fakePage());
    const r = await d.closeTab({ index: 0 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("last remaining tab");
  });

  it("rejects an out-of-range index", async () => {
    const d = createDriver(fakePage());
    const r = await d.closeTab({ index: 7 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("no tab at index 7");
  });
});

describe("PageDriver.download", () => {
  it("fetches in-page and reports the byte count", async () => {
    const evaluate = vi.fn(async () => ({ ok: true, bytes: 1234 }) as never);
    const d = createDriver(fakePage({ evaluate }));
    const r = await d.download({ url: "https://example.com/f.pdf", filename: "f.pdf" });
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("1234");
  });

  it("reports failure when the in-page fetch fails", async () => {
    const evaluate = vi.fn(async () => ({ ok: false, status: 404 }) as never);
    const d = createDriver(fakePage({ evaluate }));
    const r = await d.download({ url: "https://example.com/missing.pdf" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("404");
  });
});

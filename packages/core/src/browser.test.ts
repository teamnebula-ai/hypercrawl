import { describe, it, expect, afterAll, vi } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser } from "playwright";
import { fetchRenderedHtml, runActions, type ActionablePage } from "./browser.js";

const dir = mkdtempSync(join(tmpdir(), "hc-browser-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("fetchRenderedHtml", () => {
  it("returns the rendered HTML of a page (incl. JS-set content)", async () => {
    const file = join(dir, "page.html");
    writeFileSync(
      file,
      `<html><body><div id="x">orig</div><script>document.getElementById('x').textContent='rendered'</script></body></html>`,
    );
    const html = await fetchRenderedHtml(pathToFileURL(file).href);
    expect(html).toContain("rendered");
  }, 30000);

  it("routes through newContext seeded with storageState when provided", async () => {
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      content: vi.fn().mockResolvedValue("<html>authed</html>"),
    };
    const context = {
      newPage: vi.fn().mockResolvedValue(page),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const browser = {
      newContext: vi.fn().mockResolvedValue(context),
      newPage: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Browser;

    const storageState = { cookies: [{ name: "sid" }], origins: [] };
    const html = await fetchRenderedHtml("https://example.com", {
      storageState,
      browser,
    });

    expect(html).toBe("<html>authed</html>");
    expect((browser.newContext as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      expect.objectContaining({ storageState, userAgent: expect.any(String) }),
    );
    expect((context.newPage as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect((browser.newPage as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect((context.close as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });

  it("sends a realistic (non-headless) User-Agent by default", async () => {
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      content: vi.fn().mockResolvedValue("<html>ok</html>"),
    };
    const context = { newPage: vi.fn().mockResolvedValue(page), close: vi.fn().mockResolvedValue(undefined) };
    const browser = {
      newContext: vi.fn().mockResolvedValue(context),
      newPage: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Browser;

    await fetchRenderedHtml("https://example.com", { browser });

    const opts = (browser.newContext as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(opts.userAgent).toMatch(/Chrome\/\d/);
    expect(opts.userAgent).not.toMatch(/Headless/i);
    expect(opts.storageState).toBeUndefined();
  });
});

describe("runActions", () => {
  it("runs click/fill/wait steps in order with the right args", async () => {
    const calls: string[] = [];
    const page = {
      click: vi.fn(async (s: string) => { calls.push(`click:${s}`); }),
      fill: vi.fn(async (s: string, v: string) => { calls.push(`fill:${s}=${v}`); }),
      waitForSelector: vi.fn(async (s: string) => { calls.push(`waitSel:${s}`); }),
      waitForTimeout: vi.fn(async (ms: number) => { calls.push(`waitMs:${ms}`); }),
    } satisfies ActionablePage;

    await runActions(page, [
      { type: "fill", selector: "#q", value: "data" },
      { type: "click", selector: "button:has-text('Search')" },
      { type: "waitForTimeout", ms: 500 },
      { type: "waitForSelector", selector: "a[href*='AUC']" },
    ]);

    expect(calls).toEqual([
      "fill:#q=data",
      "click:button:has-text('Search')",
      "waitMs:500",
      "waitSel:a[href*='AUC']",
    ]);
  });

  it("propagates a step failure (fail-fast, no swallow)", async () => {
    const page = {
      click: vi.fn(async () => { throw new Error("element not found"); }),
      fill: vi.fn(),
      waitForSelector: vi.fn(),
      waitForTimeout: vi.fn(),
    } as unknown as ActionablePage;
    await expect(runActions(page, [{ type: "click", selector: "#nope" }])).rejects.toThrow(/element not found/);
  });
});

import { describe, it, expect, afterAll, vi } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser } from "playwright";
import { fetchRenderedHtml } from "./browser.js";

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

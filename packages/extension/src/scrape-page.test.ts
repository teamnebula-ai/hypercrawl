/**
 * "Scrape this page": inject the extractor into the clicked tab, then save the
 * rows on the hosted server. chrome.scripting, storage and fetch are faked.
 */
import { describe, expect, it, vi } from "vitest";
import { createScrapeHandler, scrapePage } from "./scrape-page.js";
import { extractPageRows } from "./page-extract.js";
import { extractLinkedInRows } from "./linkedin-extract.js";

const rows = [{ title: "Ada Example", url: "https://example.test/in/ada" }, { title: "Bo Sample" }];
function fakes(stored: Record<string, unknown> = { serverUrl: "https://hc.example.test/", apiKey: "hc_key" }, result: unknown = {
  url: "https://example.test/list", title: "List", kind: "cards", rows,
}) {
  return {
    scripting: { executeScript: vi.fn(async () => [{ result }]) },
    storage: { get: vi.fn(async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, stored[k]]))) },
    fetchFn: vi.fn(async () => new Response(JSON.stringify({ datasetId: "ds-1", itemCount: 2, expiresAt: "2026-10-17T15:00:00.000Z" }))),
  };
}
const formatTime = (iso: string) => `[${iso}]`;
const run = (f: ReturnType<typeof fakes>, tabUrl = "https://example.test/list") =>
  scrapePage({ ...f, tabId: 7, tabUrl, formatTime });

describe("scrapePage", () => {
  it("extracts in the isolated world and saves the rows as a 72-hour dataset", async () => {
    const f = fakes();
    expect(await run(f)).toEqual({
      message: "Saved 2 rows as dataset ds-1, deleted [2026-10-17T15:00:00.000Z].", datasetId: "ds-1",
    });
    expect(f.scripting.executeScript).toHaveBeenCalledWith({ target: { tabId: 7 }, world: "ISOLATED", func: extractPageRows });
    const [url, init] = f.fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://hc.example.test/v1/datasets");
    expect(init.headers).toEqual({ "content-type": "application/json", authorization: "Bearer hc_key" });
    expect(JSON.parse(init.body as string)).toEqual({ sourceUrl: "https://example.test/list", title: "List", kind: "cards", rows });
  });

  it.each([
    "https://www.linkedin.com/sales/search/people?query=(x)&sessionId=abc",
    "https://www.linkedin.com/sales/lists/people/7300000000000000000",
    "https://www.linkedin.com/search/results/people/?keywords=founder",
  ])("uses the LinkedIn list extractor on %s", async (tabUrl) => {
    const f = fakes();
    await run(f, tabUrl);
    expect(f.scripting.executeScript).toHaveBeenCalledWith({ target: { tabId: 7 }, world: "ISOLATED", func: extractLinkedInRows, args: [{}] });
  });
  it("keeps the generic extractor on other LinkedIn pages and other sites", async () => {
    for (const tabUrl of ["https://www.linkedin.com/in/someone/", "https://example.test/list"]) {
      const f = fakes();
      await run(f, tabUrl);
      expect(f.scripting.executeScript).toHaveBeenCalledWith({ target: { tabId: 7 }, world: "ISOLATED", func: extractPageRows });
    }
  });
  it("refuses to run without a hosted server and never saves locally", async () => {
    for (const stored of [{}, { apiKey: "hc_key" }, { serverUrl: "https://hc.example.test" }]) {
      const f = fakes(stored);
      await expect(run(f)).rejects.toThrow(/Settings/);
      expect(f.scripting.executeScript).not.toHaveBeenCalled();
      expect(f.fetchFn).not.toHaveBeenCalled();
    }
  });

  it("refuses non-web tabs, empty pages and server errors with the reason", async () => {
    await expect(run(fakes(), "chrome://extensions")).rejects.toThrow(/website/);
    await expect(run(fakes(undefined, { url: "https://example.test", title: "", kind: "cards", rows: [] }))).rejects.toThrow(/No list or table/);
    const f = fakes();
    f.fetchFn.mockResolvedValueOnce(new Response(JSON.stringify({ error: "api key not permitted for datasets" }), { status: 403 }));
    await expect(run(f)).rejects.toThrow("HyperCrawl answered 403: api key not permitted for datasets");
  });
});

describe("createScrapeHandler", () => {
  const api = (f: ReturnType<typeof fakes>) => ({ runtime: { id: "ext" }, scripting: f.scripting, storage: { local: f.storage } });

  it("answers the popup with the saved message", async () => {
    const f = fakes();
    const handle = createScrapeHandler(api(f), { fetchFn: f.fetchFn, formatTime });
    expect(await handle({ type: "scrape.page", tabId: 7, tabUrl: "https://example.test/list" }, { id: "ext" }))
      .toEqual({ ok: true, message: "Saved 2 rows as dataset ds-1, deleted [2026-10-17T15:00:00.000Z].", datasetId: "ds-1" });
  });

  it("ignores other messages and refuses senders other than this extension's popup", async () => {
    const f = fakes();
    const handle = createScrapeHandler(api(f), { fetchFn: f.fetchFn, formatTime });
    expect(await handle({ type: "other" }, { id: "ext" })).toBeUndefined();
    const msg = { type: "scrape.page", tabId: 7, tabUrl: "https://example.test/list" };
    expect(await handle(msg, { id: "other-ext" })).toEqual({ ok: false, error: "Scrape requests come only from the Collector popup." });
    expect(await handle(msg, { id: "ext", tab: { id: 3 } })).toMatchObject({ ok: false });
    expect(f.scripting.executeScript).not.toHaveBeenCalled();
  });

  it("reports a missing scripting permission instead of throwing", async () => {
    const f = fakes();
    const handle = createScrapeHandler({ runtime: { id: "ext" }, storage: { local: f.storage } }, { fetchFn: f.fetchFn });
    expect(await handle({ type: "scrape.page", tabId: 7, tabUrl: "https://example.test/list" }, { id: "ext" }))
      .toEqual({ ok: false, error: "Allow Chrome's scripting permission to scrape pages." });
  });
});

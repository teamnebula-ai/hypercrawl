/** Phase 4 R7: `hypercrawl crawl` returns markdown for PDF / Office URLs. */
import { describe, expect, it, vi } from "vitest";

vi.mock("@hypercrawl/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hypercrawl/registry")>()),
  getSession: vi.fn(async () => null),
}));

import { crawlCmd } from "./commands.js";
import { documentFixtures } from "../../core/src/documents/__fixtures__/generate.js";

const byName = (n: string) => documentFixtures().find((f) => f.name === n)!;
const fetcher = (bytes: Buffer, contentType: string) =>
  vi.fn(async (url: string) => ({ url, status: 200, contentType, bytes }));

describe("crawlCmd routes documents", () => {
  it("a .pdf URL is fetched and returned as markdown, not rendered", async () => {
    const fetchHtml = vi.fn(async () => { throw new Error("page.goto: Download is starting"); });
    const md = await crawlCmd({}, "https://example.com/files/report.pdf", "markdown", {
      fetchHtml,
      fetchDocument: fetcher(byName("report.pdf").bytes, "application/pdf"),
    });
    expect(fetchHtml).not.toHaveBeenCalled();
    expect(md).toContain("| Northern Terraces | 14 | 312.5 |");
    expect(md).toContain("[page 2]");
  });

  it("a navigation that aborts as a download falls back to the document", async () => {
    const md = await crawlCmd({}, "https://example.com/download?id=7", "markdown", {
      fetchHtml: async () => { throw new Error("net::ERR_ABORTED at https://example.com/download?id=7"); },
      fetchDocument: fetcher(byName("transit.pptx").bytes, "application/octet-stream"),
    });
    expect(md).toContain("Slide 2: What Changed");
  });

  it("--paginate on a document URL returns the document", async () => {
    const md = await crawlCmd({}, "https://example.com/stock.xlsx", "markdown", {
      paginate: { maxPages: 3 } as never,
      fetchPages: async () => { throw new Error("should not paginate a document"); },
      fetchDocument: fetcher(byName("inventory.xlsx").bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    });
    expect(md).toContain("HX-330");
  });

  it("ordinary pages render exactly as before; HYPERCRAWL_DOCUMENTS=0 turns routing off", async () => {
    const fetchDocument = fetcher(byName("report.pdf").bytes, "application/pdf");
    const page = await crawlCmd({}, "https://example.com/about", "html", { fetchHtml: async () => "<main>About</main>", fetchDocument });
    expect(page).toBe("<main>About</main>");
    const off = await crawlCmd({ HYPERCRAWL_DOCUMENTS: "0" }, "https://example.com/r.pdf", "html", { fetchHtml: async () => "<p>viewer</p>", fetchDocument });
    expect(off).toBe("<p>viewer</p>");
    expect(fetchDocument).not.toHaveBeenCalled();
  });
});

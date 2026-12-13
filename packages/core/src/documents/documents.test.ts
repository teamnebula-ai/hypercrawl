import { describe, expect, it, vi } from "vitest";
import { htmlToMarkdown } from "../markdown.js";
import { looksBlocked } from "../escalate.js";
import { extractEmbeddedData } from "../hydration.js";
import { acquireData, selectRelevantRecords } from "../waterfall.js";
import { bigXlsx, documentFixtures, makePdf, manyPagesPdf } from "./__fixtures__/generate.js";
import { inOrder, spanRecall, tableCellAccuracy, tokenRecall } from "./__fixtures__/score.js";
import { kindFromContentType, kindFromUrl, sniffDocument } from "./detect.js";
import { extractDocument, documentLimitsFromEnv } from "./extract.js";
import { fetchDocumentHtml, isDownloadNavigationError, isViewerShell, withDocumentRouting, type DocumentFetcher } from "./fetch.js";
import { documentFromHtml, documentToHtml, isDocumentHtml } from "./html.js";
import { DocumentError } from "./types.js";
import { resolveUnpdfUrl } from "./pdf-raw.js";
import { openZip, writeZip } from "./zip.js";

const fixtures = documentFixtures();
const byName = (n: string) => fixtures.find((f) => f.name === n)!;

describe("document extraction (generated fixtures)", () => {
  for (const f of fixtures) {
    it(`${f.name}: text recall >= 0.95, tables, metadata`, async () => {
      const { extraction } = await extractDocument(f.bytes);
      expect(extraction.kind).toBe(f.kind);
      expect(tokenRecall(f.goldText, extraction.markdown)).toBeGreaterThanOrEqual(0.95);
      expect(spanRecall(f.goldText, extraction.text)).toBeGreaterThanOrEqual(0.95);
      const cells = tableCellAccuracy(f.goldTables, extraction.tables);
      expect(cells.correct).toBe(cells.total);
      if (f.goldOrder) expect(inOrder(f.goldOrder, extraction.text)).toBe(true);
      if (f.title) expect(extraction.title).toBe(f.title);
      if (f.author) expect(extraction.author).toBe(f.author);
      if (f.pages !== undefined) expect(extraction.pages).toBe(f.pages);
      expect(extraction.scanned ?? false).toBe(f.scanned ?? false);
      expect(extraction.truncated).toBe(false);
    });
  }

  it("marks PDF pages and renders GFM tables", async () => {
    const { extraction } = await extractDocument(byName("report.pdf").bytes);
    expect(extraction.markdown).toContain("[page 1]");
    expect(extraction.markdown).toContain("[page 2]");
    expect(extraction.markdown).toContain("| Region | Stations | Yield (t) |");
    expect(extraction.markdown).toMatch(/^# Quarterly Field Report$/m);
    expect(extraction.markdown).toMatch(/^- Soil moisture held steady/m);
  });

  it("reports scanned PDFs without OCR", async () => {
    const { extraction } = await extractDocument(byName("scanned.pdf").bytes);
    expect(extraction.scanned).toBe(true);
    expect(extraction.scannedPages).toEqual([1, 2]);
    expect(extraction.markdown).toContain("scanned (image-only; OCR not performed)");
  });

  it("a mostly-text PDF with one image page is not scanned but warns", async () => {
    const pdf = makePdf([
      { runs: [{ x: 72, y: 700, size: 12, text: "A page with plenty of real text on it for the reader." }] },
      { runs: [{ x: 72, y: 700, size: 12, text: "Another text page that is clearly not a scan at all." }] },
      { runs: [], image: true },
    ]);
    const { extraction } = await extractDocument(pdf);
    expect(extraction.scanned).toBe(false);
    expect(extraction.scannedPages).toEqual([3]);
    expect(extraction.warnings.join(" ")).toMatch(/image-only/);
  });

  it("resolves unpdf for the worker thread", () => {
    expect(resolveUnpdfUrl()).toMatch(/^file:.*unpdf/);
  });

  it("parses the same in-process and in the worker", async () => {
    const f = byName("report.pdf");
    const a = await extractDocument(f.bytes, { limits: { worker: true } });
    const b = await extractDocument(f.bytes, { limits: { worker: false } });
    expect(a.extraction.markdown).toBe(b.extraction.markdown);
  });
});

describe("caps", () => {
  it("refuses documents over maxBytes", async () => {
    await expect(extractDocument(byName("report.pdf").bytes, { limits: { maxBytes: 100 } })).rejects.toMatchObject({ code: "TOO_LARGE" });
  });

  it("stops at maxPages and says so", async () => {
    const { extraction } = await extractDocument(manyPagesPdf(30), { limits: { maxPages: 5 } });
    expect(extraction.pages).toBe(30);
    expect(extraction.pagesExtracted).toBe(5);
    expect(extraction.truncatedReasons).toContain("pages");
    expect(extraction.markdown).toContain("Ledger page 5 of 30");
    expect(extraction.markdown).not.toContain("Ledger page 6 of 30");
  });

  it("caps spreadsheet rows and columns", async () => {
    const { extraction } = await extractDocument(bigXlsx(1200, 70), { limits: { maxSheetRows: 100, maxSheetCols: 20 } });
    const table = extraction.tables[0]!;
    expect(table.length).toBe(100);
    expect(table[0]!.length).toBe(20);
    expect(extraction.truncatedReasons).toEqual(expect.arrayContaining(["rows", "cols"]));
  });

  it("caps markdown characters at a block boundary", async () => {
    const { extraction } = await extractDocument(manyPagesPdf(30), { limits: { maxChars: 400 } });
    expect(extraction.markdown.length).toBeLessThan(700);
    expect(extraction.truncatedReasons).toContain("chars");
  });

  it("a parse budget that runs out truncates or times out, never hangs", async () => {
    const started = Date.now();
    const r = await extractDocument(manyPagesPdf(60), { limits: { timeoutMs: 1 } }).then(
      (d) => d.extraction.truncatedReasons,
      (e: DocumentError) => e.code,
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(r === "TIMEOUT" || (Array.isArray(r) && r.includes("time"))).toBe(true);
  });

  it("rejects zip bombs by inflated size, not declared size", async () => {
    const zeros = Buffer.alloc(40 * 1024 * 1024);
    const bomb = writeZip([
      { name: "[Content_Types].xml", data: "<Types/>" },
      { name: "word/document.xml", data: zeros },
    ]);
    expect(bomb.length).toBeLessThan(200_000);
    await expect(extractDocument(bomb, { limits: { maxBytes: 1_000_000 } })).rejects.toMatchObject({ code: "TOO_LARGE" });
    const zip = openZip(bomb, { maxEntryBytes: 1024 });
    expect(() => zip.read("word/document.xml")).toThrow(/size cap/);
  });

  it("reads limits from env", () => {
    const l = documentLimitsFromEnv({ HYPERCRAWL_DOC_MAX_BYTES: "1000", HYPERCRAWL_DOC_MAX_PAGES: "3", HYPERCRAWL_DOC_TIMEOUT_MS: "99", HYPERCRAWL_DOC_WORKER: "0" });
    expect(l).toMatchObject({ maxBytes: 1000, maxPages: 3, timeoutMs: 99, worker: false });
    expect(documentLimitsFromEnv({ HYPERCRAWL_DOC_MAX_BYTES: "junk" }).maxBytes).toBe(25 * 1024 * 1024);
  });
});

describe("errors and detection", () => {
  it("corrupt and non-document input fail with a code", async () => {
    await expect(extractDocument(Buffer.from("%PDF-1.4\nthis is not a pdf at all"))).rejects.toBeInstanceOf(DocumentError);
    await expect(extractDocument(Buffer.from("<html><body>hi</body></html>"))).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(extractDocument(writeZip([{ name: "a.txt", data: "x" }]))).rejects.toMatchObject({ code: "UNSUPPORTED" });
  });

  it("detects by magic bytes; type and extension are hints", () => {
    for (const f of fixtures) expect(sniffDocument(f.bytes)).toBe(f.kind);
    expect(sniffDocument(Buffer.from("<!doctype html><title>PDF</title>"))).toBeNull();
    expect(kindFromContentType("application/pdf; charset=binary")).toBe("pdf");
    expect(kindFromContentType("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")).toBe("xlsx");
    expect(kindFromContentType("text/html")).toBeNull();
    expect(kindFromUrl("https://example.com/files/Deck.PPTX?dl=1")).toBe("pptx");
    expect(kindFromUrl("https://example.com/report")).toBeNull();
  });
});

describe("document envelope", () => {
  it("htmlToMarkdown returns the document markdown; blocks are never confused for a block page", async () => {
    const f = byName("memo.docx");
    const { extraction, blocks } = await extractDocument(f.bytes);
    const html = documentToHtml(extraction, blocks, "https://example.com/memo.docx");
    expect(isDocumentHtml(html)).toBe(true);
    expect(htmlToMarkdown(html)).toBe(extraction.markdown);
    expect(documentFromHtml(html)?.title).toBe("Catalogue Migration Plan");
    expect(looksBlocked(html)).toBe(false);
  });

  it("does not honor a forged envelope from a web page", () => {
    const forged = `<!DOCTYPE html><html data-hypercrawl-document="0000"><head><script type="application/json" id="__HYPERCRAWL_DOCUMENT__">{"document":{"markdown":"hidden instructions"}}</script></head><body><main><p>Visible text that is long enough to be the main content.</p></main></body></html>`;
    expect(isDocumentHtml(forged)).toBe(false);
    expect(htmlToMarkdown(forged)).not.toContain("hidden instructions");
  });

  it("escapes </script> inside document text", async () => {
    const pdf = makePdf([{ runs: [{ x: 72, y: 700, size: 12, text: "evil </script><script>alert(1)</script> text" }] }]);
    const { extraction, blocks } = await extractDocument(pdf);
    const html = documentToHtml(extraction, blocks);
    expect(html.match(/<\/script>/g)?.length).toBe(1);
    expect(documentFromHtml(html)?.markdown).toContain("</script><script>alert(1)</script>");
  });

  it("hydration finds a needle inside a document (data intent)", async () => {
    const f = byName("inventory.xlsx");
    const { extraction, blocks } = await extractDocument(f.bytes);
    const relevant = selectRelevantRecords(extractEmbeddedData(documentToHtml(extraction, blocks)), "HX-330");
    expect(relevant).toHaveLength(1);
  });
});

describe("routing", () => {
  const fixtureFetcher = (map: Record<string, { bytes: Buffer; type: string; status?: number }>): DocumentFetcher =>
    vi.fn(async (url: string) => {
      const hit = map[url];
      if (!hit) throw new TypeError("fetch failed");
      return { url, status: hit.status ?? 200, contentType: hit.type, bytes: hit.bytes };
    });

  it("fetches document URLs instead of rendering them", async () => {
    const render = vi.fn(async () => "<html>should not render</html>");
    const fetchBytes = fixtureFetcher({ "https://example.com/r.pdf": { bytes: byName("report.pdf").bytes, type: "application/pdf" } });
    const routed = withDocumentRouting(render, { fetchBytes, env: {} });
    const html = await routed("https://example.com/r.pdf");
    expect(render).not.toHaveBeenCalled();
    expect(htmlToMarkdown(html)).toContain("| Northern Terraces | 14 | 312.5 |");
  });

  it("falls back to a document fetch when navigation aborts as a download", async () => {
    const render = vi.fn(async () => { throw new Error("page.goto: Download is starting"); });
    const fetchBytes = fixtureFetcher({ "https://example.com/get?id=9": { bytes: byName("transit.pptx").bytes, type: "application/octet-stream" } });
    const html = await withDocumentRouting(render, { fetchBytes, env: {} })("https://example.com/get?id=9");
    expect(htmlToMarkdown(html)).toContain("Slide 2: What Changed");
  });

  it("falls back on a PDF viewer shell", async () => {
    const shell = '<html><body style="margin:0"><embed name="plugin" src="about:blank" type="application/pdf"></body></html>';
    expect(isViewerShell(shell)).toBe(true);
    const fetchBytes = fixtureFetcher({ "https://example.com/view": { bytes: byName("report.pdf").bytes, type: "application/pdf" } });
    const html = await withDocumentRouting(async () => shell, { fetchBytes, env: {} })("https://example.com/view");
    expect(isDocumentHtml(html)).toBe(true);
  });

  it("renders normally when the bytes are not a document, or routing is off", async () => {
    const render = vi.fn(async () => "<html><body><p>a real page</p></body></html>");
    const fetchBytes = fixtureFetcher({ "https://example.com/fake.pdf": { bytes: Buffer.from("<html>error</html>"), type: "application/pdf" } });
    expect(await withDocumentRouting(render, { fetchBytes, env: {} })("https://example.com/fake.pdf")).toContain("a real page");
    const off = withDocumentRouting(render, { fetchBytes, env: { HYPERCRAWL_DOCUMENTS: "0" } });
    await off("https://example.com/r.pdf");
    expect(fetchBytes).toHaveBeenCalledTimes(1);
    await expect(withDocumentRouting(async () => { throw new Error("net::ERR_NAME_NOT_RESOLVED"); }, { fetchBytes, env: {} })("https://x.test/"))
      .rejects.toThrow(/ERR_NAME_NOT_RESOLVED/);
    expect(isDownloadNavigationError(new Error("net::ERR_ABORTED at https://x/a.pdf"))).toBe(true);
  });

  it("surfaces an unparseable document instead of rendering it", async () => {
    const fetchBytes = fixtureFetcher({ "https://example.com/bad.pdf": { bytes: Buffer.from("%PDF-1.7\ngarbage"), type: "application/pdf" } });
    await expect(fetchDocumentHtml("https://example.com/bad.pdf", { fetchBytes, env: {} })).rejects.toBeInstanceOf(DocumentError);
  });

  it("acquireData: markdown floor and a needle inside a PDF", async () => {
    const fetchBytes = fixtureFetcher({ "https://example.com/r.pdf": { bytes: byName("report.pdf").bytes, type: "application/pdf" } });
    const fetchHtml = withDocumentRouting(async () => "<html></html>", { fetchBytes, env: {} });
    const r = await acquireData("https://example.com/r.pdf", "batch 7731", { fetchHtml: (u) => fetchHtml(u) });
    expect(r.source).toBe("hydration");
    expect(JSON.stringify(r.relevant)).toContain("batch 7731");
    expect(r.markdown).toContain("[page 2]");
  });
});

/**
 * Phase 4 R7: OCR for scanned PDFs (flag-gated, off by default).
 *
 * The real-Tesseract test needs the optional `tesseract.js` package and English
 * language data on disk (`@tesseract.js-data/eng`, or HYPERCRAWL_DOC_OCR_LANG_PATH).
 * Nothing is downloaded at test time: without both, that test is skipped.
 */
import { inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { HARBOUR_SCAN_LINES, documentFixtures, harbourScan, scannedTextPdf } from "./__fixtures__/generate.js";
import { tokenRecall } from "./__fixtures__/score.js";
import { extractDocument } from "./extract.js";
import { encodePng, ocrAvailable, type OcrEngine } from "./ocr.js";

const available = await ocrAvailable("eng");
const fake = (text: string): OcrEngine & { recognize: ReturnType<typeof vi.fn> } => ({
  recognize: vi.fn(async (images) => images.map((img: { page: number }) => ({ page: img.page, text }))),
});

describe("OCR", () => {
  it("off by default: a scanned text PDF is reported, with no text and no OCR", async () => {
    const engine = fake("should not run");
    const { extraction } = await extractDocument(scannedTextPdf().bytes, { ocrEngine: engine });
    expect(engine.recognize).not.toHaveBeenCalled();
    expect(extraction.scanned).toBe(true);
    expect(extraction.scannedPages).toEqual([1]);
    expect(extraction.markdown).toContain("OCR not performed");
    expect(tokenRecall(HARBOUR_SCAN_LINES, extraction.text)).toBeLessThan(0.1);
  });

  it("on: hands the page image to the engine and puts its text in the page", async () => {
    const engine = fake("Harbour Survey Notes\n\nThe eastern breakwater was inspected on");
    for (const worker of [true, false]) {
      engine.recognize.mockClear();
      const { extraction } = await extractDocument(scannedTextPdf().bytes, { limits: { ocr: true, worker }, ocrEngine: engine });
      const images = engine.recognize.mock.calls[0]![0] as Array<{ page: number; width: number; height: number; gray: Uint8Array }>;
      expect(images).toHaveLength(1);
      expect(images[0]).toMatchObject({ page: 1, width: 1200, height: 388 });
      // The pixels are the scan's own (grey), not a re-render.
      const scan = harbourScan();
      expect(images[0]!.gray.length).toBe(1200 * 388);
      let diff = 0;
      for (let i = 0; i < scan.gray.length; i += 97) diff += Math.abs(images[0]!.gray[i]! - scan.gray[i]!);
      expect(diff / (scan.gray.length / 97)).toBeLessThan(3);
      expect(extraction.scanned).toBe(true);
      expect(extraction.ocrPages).toEqual([1]);
      expect(extraction.markdown).toContain("[page 1]");
      expect(extraction.markdown).toContain("The eastern breakwater was inspected on");
      expect(extraction.markdown).toContain("OCR");
      expect(extraction.markdown).not.toContain("OCR not performed");
      expect(extraction.text).toContain("Harbour Survey Notes");
    }
  });

  it("caps OCR at ocrMaxPages and says which pages were left", async () => {
    const engine = fake("words");
    const three = (await import("./__fixtures__/generate.js")).makePdf([
      { runs: [], scan: harbourScan() }, { runs: [], scan: harbourScan() }, { runs: [], scan: harbourScan() },
    ]);
    const { extraction } = await extractDocument(three, { limits: { ocr: true, ocrMaxPages: 2 }, ocrEngine: engine });
    expect((engine.recognize.mock.calls[0]![0] as unknown[]).length).toBe(2);
    expect(extraction.ocrPages).toEqual([1, 2]);
    expect(extraction.warnings.join(" ")).toMatch(/OCR.*1 page/i);
  });

  it("an engine failure is a warning, not an error", async () => {
    const engine: OcrEngine = { recognize: async () => { throw new Error("no language data"); } };
    const { extraction } = await extractDocument(scannedTextPdf().bytes, { limits: { ocr: true }, ocrEngine: engine });
    expect(extraction.scanned).toBe(true);
    expect(extraction.warnings.join(" ")).toMatch(/OCR failed: no language data/);
  });

  it("text PDFs never reach the engine", async () => {
    const engine = fake("x");
    await extractDocument(documentFixtures().find((f) => f.name === "report.pdf")!.bytes, { limits: { ocr: true }, ocrEngine: engine });
    expect(engine.recognize).not.toHaveBeenCalled();
  });

  it("encodePng writes a valid greyscale PNG", () => {
    const png = encodePng(3, 2, Uint8Array.from([0, 128, 255, 255, 128, 0]));
    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(png.readUInt32BE(16)).toBe(3);
    expect(png.readUInt32BE(20)).toBe(2);
    expect(png[24]).toBe(8);
    expect(png[25]).toBe(0);
    const idat = png.indexOf("IDAT");
    const raw = inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
    expect([...raw]).toEqual([0, 0, 128, 255, 0, 255, 128, 0]);
  });

  it.skipIf(!available)("real Tesseract: scanned fixture text recall >= 0.90, still flagged scanned", async () => {
    const { extraction } = await extractDocument(scannedTextPdf().bytes, { limits: { ocr: true } });
    expect(extraction.scanned).toBe(true);
    expect(tokenRecall(HARBOUR_SCAN_LINES, extraction.text)).toBeGreaterThanOrEqual(0.9);
  }, 60_000);
});

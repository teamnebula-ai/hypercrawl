/** Phase 4 R7: legacy Office binaries (.doc, .xls, .ppt) via an OLE2 compound-file reader. */
import { describe, expect, it } from "vitest";
import { htmlToMarkdown } from "../markdown.js";
import { legacyFixtures, makePpt, writeCfb } from "./__fixtures__/generate.js";
import { inOrder, spanRecall, tableCellAccuracy, tokenRecall } from "./__fixtures__/score.js";
import { openCfb } from "./cfb.js";
import { kindFromContentType, kindFromUrl, sniffDocument } from "./detect.js";
import { extractDocument } from "./extract.js";
import { withDocumentRouting } from "./fetch.js";

const fx = legacyFixtures();
const byName = (n: string) => fx.find((f) => f.name === n)!;

describe("legacy Office formats", () => {
  for (const f of fx) {
    it(`${f.name}: kind, text recall >= 0.95, tables, order`, async () => {
      const { extraction } = await extractDocument(f.bytes);
      expect(extraction.kind).toBe(f.kind);
      expect(tokenRecall(f.goldText, extraction.markdown)).toBeGreaterThanOrEqual(0.95);
      expect(spanRecall(f.goldText, extraction.text)).toBeGreaterThanOrEqual(0.95);
      const cells = tableCellAccuracy(f.goldTables, extraction.tables);
      expect(cells.correct).toBe(cells.total);
      if (f.goldOrder) expect(inOrder(f.goldOrder, extraction.text)).toBe(true);
      if (f.pages !== undefined) expect(extraction.pages).toBe(f.pages);
    });
  }

  it(".xls dates come out ISO, using the workbook's formats", async () => {
    const { extraction } = await extractDocument(byName("deliveries.xls").bytes);
    expect(extraction.tables[0]![1]).toEqual(["DV-7781", "Quayside", "42", "2024-03-15", "2024-03-15T14:30:00"]);
  });

  it(".ppt slides are headed like .pptx, notes kept, master text dropped", async () => {
    const { extraction } = await extractDocument(byName("survey.ppt").bytes);
    expect(extraction.markdown).toContain("Slide 2: Findings");
    expect(extraction.markdown).toContain("Valve parts are on order.");
    expect(extraction.markdown).not.toContain("Click to edit Master");
  });

  it("detects legacy kinds by bytes, type and extension", () => {
    for (const f of fx) expect(sniffDocument(f.bytes)).toBe(f.kind);
    expect(kindFromContentType("application/msword")).toBe("doc");
    expect(kindFromContentType("application/vnd.ms-excel")).toBe("xls");
    expect(kindFromContentType("application/vnd.ms-powerpoint")).toBe("ppt");
    expect(kindFromUrl("https://example.com/a/Minutes.DOC")).toBe("doc");
    expect(kindFromUrl("https://example.com/a/b.xls")).toBe("xls");
    expect(kindFromUrl("https://example.com/a/b.ppt")).toBe("ppt");
  });

  it("an Excel 5/95 workbook (BIFF5 'Book' stream) is a clear unsupported legacy format", async () => {
    const book = Buffer.alloc(4096);
    // BOF record, BIFF5 version 0x0500, worksheet globals.
    book.writeUInt16LE(0x0809, 0); book.writeUInt16LE(8, 2); book.writeUInt16LE(0x0500, 4); book.writeUInt16LE(0x0005, 6);
    await expect(extractDocument(writeCfb([{ name: "Book", data: book }]))).rejects.toMatchObject({
      code: "UNSUPPORTED",
      message: expect.stringMatching(/unsupported legacy format/i),
    });
  });

  it("an OLE file with no Office stream is a clear unsupported legacy format", async () => {
    await expect(extractDocument(writeCfb([{ name: "Contents", data: Buffer.alloc(4096, 1) }]))).rejects.toMatchObject({
      code: "UNSUPPORTED",
      message: expect.stringMatching(/unsupported legacy format/i),
    });
  });

  it("an encrypted OOXML package (OLE EncryptedPackage) is ENCRYPTED", async () => {
    await expect(extractDocument(writeCfb([{ name: "EncryptionInfo", data: Buffer.alloc(4096) }, { name: "EncryptedPackage", data: Buffer.alloc(4096) }])))
      .rejects.toMatchObject({ code: "ENCRYPTED" });
  });

  it("the compound-file reader lists streams and survives a cyclic FAT", () => {
    const ppt = makePpt([{ title: "One", body: ["two"] }]);
    const cfb = openCfb(ppt);
    expect(cfb.names).toEqual(expect.arrayContaining(["PowerPoint Document", "Current User"]));
    expect(cfb.read("powerpoint document")!.length).toBeGreaterThanOrEqual(4096);
    // Point the first FAT entry of the stream chain back at itself.
    const broken = Buffer.from(ppt);
    const fatAt = 512; // sector 0 is the FAT in writeCfb's layout
    const firstData = 2; // FAT sector, directory sector, then the first stream
    broken.writeUInt32LE(firstData, fatAt + firstData * 4);
    expect(() => openCfb(broken).read("PowerPoint Document")).toThrow(/cycl|chain|corrupt/i);
  });

  it("a .doc URL is routed and returned as markdown", async () => {
    const f = byName("library-hours.doc");
    const routed = withDocumentRouting(async () => { throw new Error("Download is starting"); }, {
      env: {},
      fetchBytes: async (url) => ({ url, status: 200, contentType: "application/msword", bytes: f.bytes }),
    });
    expect(htmlToMarkdown(await routed("https://example.com/hours.doc"))).toContain("Saturday hours run from ten until four");
  });
});

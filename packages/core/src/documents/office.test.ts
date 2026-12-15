/** Phase 4 R7: DOCX/XLSX/PPTX (and legacy Office) parse in a terminable worker thread. */
import { describe, expect, it } from "vitest";
import { documentFixtures } from "./__fixtures__/generate.js";
import { extractDocument } from "./extract.js";
import { parseOfficeIsolated } from "./office.js";
import { DEFAULT_DOCUMENT_LIMITS, type OfficeKind } from "./types.js";

const fixtures = documentFixtures();
const byName = (n: string) => fixtures.find((f) => f.name === n)!;
const lim = { ...DEFAULT_DOCUMENT_LIMITS };
const fixtureWorker = (name: string) => new URL(`./__fixtures__/workers/${name}`, import.meta.url).href;

describe("office parsing in a worker thread", () => {
  for (const name of ["memo.docx", "inventory.xlsx", "transit.pptx"]) {
    it(`${name}: parsed in the worker, same markdown as in-process`, async () => {
      const f = byName(name);
      const viaWorker = await parseOfficeIsolated(f.kind as OfficeKind, f.bytes, { ...lim, worker: true });
      expect(viaWorker.via).toBe("worker");
      const inProcess = await parseOfficeIsolated(f.kind as OfficeKind, f.bytes, { ...lim, worker: false });
      expect(inProcess.via).toBe("in-process");
      expect(viaWorker.result).toEqual(inProcess.result);
      const a = await extractDocument(f.bytes, { limits: { worker: true } });
      const b = await extractDocument(f.bytes, { limits: { worker: false } });
      expect(a.extraction.markdown).toBe(b.extraction.markdown);
    });
  }

  it("hard-kills a parse that never returns (TIMEOUT, bounded wall time)", async () => {
    const f = byName("memo.docx");
    const started = Date.now();
    await expect(parseOfficeIsolated(f.kind as OfficeKind, f.bytes, { ...lim, worker: true, timeoutMs: 200 }, { workerModuleUrl: fixtureWorker("hang-office.mjs") }))
      .rejects.toMatchObject({ code: "TIMEOUT" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("stops a parse that exceeds the worker memory cap (TOO_LARGE)", async () => {
    const f = byName("memo.docx");
    await expect(parseOfficeIsolated(f.kind as OfficeKind, f.bytes, { ...lim, worker: true, timeoutMs: 15_000 }, { workerModuleUrl: fixtureWorker("oom-office.mjs"), maxMemoryMb: 32 }))
      .rejects.toMatchObject({ code: "TOO_LARGE" });
  }, 20_000);

  it("falls back in-process when the worker module cannot load", async () => {
    const f = byName("inventory.xlsx");
    const r = await parseOfficeIsolated(f.kind as OfficeKind, f.bytes, { ...lim, worker: true }, { workerModuleUrl: "file:///nonexistent/office-parse.mjs" });
    expect(r.via).toBe("in-process");
    expect(JSON.stringify(r.result.blocks)).toContain("HX-330");
  });

  it("a corrupt document fails with CORRUPT from the worker", async () => {
    const broken = Buffer.from(byName("memo.docx").bytes);
    // Damage the deflated document body but keep the zip directory readable.
    for (let i = 200; i < 600; i++) broken[i] = broken[i]! ^ 0x5a;
    await expect(parseOfficeIsolated("docx", broken, { ...lim, worker: true })).rejects.toMatchObject({ code: expect.stringMatching(/CORRUPT|TOO_LARGE/) });
  });
});

/**
 * Suite 8 — documents. PDF / DOCX / XLSX / PPTX extraction, and aria vs DOM
 * read_page size for the agent.
 *
 * Fixture documents are generated in-process (original content, see
 * packages/core/src/documents/__fixtures__/generate.ts); nothing binary is
 * committed. The aria comparison scores bench/fixtures/documents/aria/snapshots.json,
 * captured from real Chromium by bench/fixtures/documents/capture-aria.ts (the bench
 * itself never launches a browser).
 *
 * | Metric | Definition |
 * | --- | --- |
 * | recall.{pdf,docx,xlsx,pptx} | lowest multiset token recall of the gold text among that format's fixtures (target >= 0.95) |
 * | recallMin | lowest of the above |
 * | spanRecall | gold spans found verbatim (whitespace/case-normalised), over all fixtures |
 * | tableCellAccuracy | gold table cells recovered at the same row/column |
 * | orderCorrect | fixtures whose reading-order spans appear in order |
 * | scannedCorrect | fixtures whose scanned flag matches gold (scanned PDF detected, text PDFs not) |
 * | metadataCorrect | title/author/page count equal gold, over the fields gold sets |
 * | capsRespected | cap checks that behaved (bytes, pages, rows, cols, chars, zip bomb, time) / checks |
 * | crawlMarkdownOk | document URLs whose crawl markdown (download-aborted render -> fetch) has recall >= 0.95 |
 * | needleFound | data intent with a needle inside the document succeeded / fixtures with a needle |
 * | ariaTokenRatio | Σ aria read_page tokens / Σ DOM read_page tokens on the saved agent pages (target <= 0.5) |
 * | ariaCharRatio | the same in characters (informational) |
 * | ariaPages | pages in the comparison set |
 * | targetsMet | 1 when recallMin >= 0.95 and ariaTokenRatio <= 0.5 |
 * | errors | fixtures that threw |
 *
 * Tokens are estimated with a fixed rule (words of up to 10 letters, digit runs of up
 * to 3, each other symbol) applied to both modes alike.
 */
import * as path from "node:path";
import {
  bigXlsx,
  documentFixtures,
  inOrder,
  manyPagesPdf,
  runDocument,
  runDocumentAcquire,
  spanRecall,
  tableCellAccuracy,
  tokenRecall,
  writeZipForBench,
} from "../adapters.js";
import type { SuiteResult } from "../lib/types.js";
import { BENCH_DIR, ratio, readJson, round } from "../lib/util.js";

export const TARGET_RECALL = 0.95;
export const TARGET_ARIA_RATIO = 0.5;

const CONTENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/octet-stream",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function estimateTokens(s: string): number {
  return s.match(/[A-Za-z]{1,10}|\d{1,3}|[^\sA-Za-z\d]/g)?.length ?? 0;
}

async function capChecks(): Promise<Array<{ id: string; ok: boolean; detail?: string }>> {
  const out: Array<{ id: string; ok: boolean; detail?: string }> = [];
  const pdf30 = manyPagesPdf(30);
  const bytes = await runDocument(pdf30, { maxBytes: 1000 });
  out.push({ id: "maxBytes", ok: !bytes.ok && bytes.errorCode === "TOO_LARGE" });
  const pages = await runDocument(pdf30, { maxPages: 5 });
  out.push({ id: "maxPages", ok: pages.ok && pages.pagesExtracted === 5 && pages.pages === 30 && pages.truncatedReasons.includes("pages") && !pages.markdown.includes("Ledger page 6 of") });
  const sheet = await runDocument(bigXlsx(1200, 70), { maxSheetRows: 100, maxSheetCols: 20 });
  const t = sheet.tables[0] ?? [];
  out.push({ id: "maxSheetRows", ok: t.length === 100 && sheet.truncatedReasons.includes("rows") });
  out.push({ id: "maxSheetCols", ok: (t[0]?.length ?? 0) === 20 && sheet.truncatedReasons.includes("cols") });
  const chars = await runDocument(pdf30, { maxChars: 400 });
  out.push({ id: "maxChars", ok: chars.ok && chars.markdown.length < 700 && chars.truncatedReasons.includes("chars") });
  const bomb = writeZipForBench([{ name: "word/document.xml", data: Buffer.alloc(40 * 1024 * 1024) }]);
  const b = await runDocument(bomb, { maxBytes: 1_000_000 });
  out.push({ id: "zipBomb", ok: !b.ok && b.errorCode === "TOO_LARGE", detail: `${bomb.length} bytes compressed` });
  const t0 = performance.now();
  const timed = await runDocument(manyPagesPdf(60), { timeoutMs: 1 });
  const elapsed = performance.now() - t0;
  out.push({ id: "timeout", ok: elapsed < 5000 && ((!timed.ok && timed.errorCode === "TIMEOUT") || timed.truncatedReasons.includes("time")), detail: `${Math.round(elapsed)} ms` });
  return out;
}

export async function runDocuments(): Promise<SuiteResult> {
  const t0 = performance.now();
  const cases: SuiteResult["cases"] = [];
  const fixtures = documentFixtures();
  const recallByKind: Record<string, number> = {};
  let spans = 0;
  let spanTotal = 0;
  let cellsCorrect = 0;
  let cellsTotal = 0;
  let orderCorrect = 0;
  let orderTotal = 0;
  let scannedCorrect = 0;
  let metaCorrect = 0;
  let metaTotal = 0;
  let crawlOk = 0;
  let needleOk = 0;
  let needleTotal = 0;
  let errors = 0;

  for (const f of fixtures) {
    const r = await runDocument(f.bytes);
    if (!r.ok) {
      errors++;
      cases.push({ id: f.name, error: r.errorCode });
      continue;
    }
    const recall = tokenRecall(f.goldText, r.markdown);
    recallByKind[f.kind] = Math.min(recallByKind[f.kind] ?? 1, recall);
    const sr = spanRecall(f.goldText, r.text);
    spans += sr * f.goldText.length;
    spanTotal += f.goldText.length;
    const cells = tableCellAccuracy(f.goldTables, r.tables);
    cellsCorrect += cells.correct;
    cellsTotal += cells.total;
    if (f.goldOrder) {
      orderTotal++;
      if (inOrder(f.goldOrder, r.text)) orderCorrect++;
    }
    if ((r.scanned ?? false) === (f.scanned ?? false)) scannedCorrect++;
    for (const [k, want] of [["title", f.title], ["author", f.author], ["pages", f.pages]] as const) {
      if (want === undefined) continue;
      metaTotal++;
      if (r[k] === want) metaCorrect++;
    }
    const url = `https://docs.example.test/files/download?id=${encodeURIComponent(f.name)}`;
    const routed = await runDocumentAcquire(url, f.bytes, CONTENT_TYPES[f.kind]!, f.needle ?? "zz-no-needle-zz");
    const crawlRecall = tokenRecall(f.goldText, routed.crawlMarkdown);
    if (crawlRecall >= TARGET_RECALL) crawlOk++;
    if (f.needle) {
      needleTotal++;
      if (routed.needleFound) needleOk++;
    }
    cases.push({
      id: f.name, kind: f.kind, recall: round(recall), spanRecall: round(sr), cells: `${cells.correct}/${cells.total}`,
      scanned: r.scanned ?? false, crawlRecall: round(crawlRecall), dataSource: routed.dataSource,
      ...(f.needle ? { needleFound: routed.needleFound } : {}),
    });
  }

  const caps = await capChecks();
  for (const c of caps) cases.push({ id: `cap/${c.id}`, ok: c.ok, ...(c.detail ? { detail: c.detail } : {}) });

  const snaps = readJson<{ capturedWith: Record<string, string>; pages: Array<{ name: string; dom: string; aria: string }> }>(
    path.join(BENCH_DIR, "fixtures", "documents", "aria", "snapshots.json"),
  );
  let ariaTok = 0;
  let domTok = 0;
  let ariaChars = 0;
  let domChars = 0;
  for (const p of snaps.pages) {
    const a = estimateTokens(p.aria);
    const d = estimateTokens(p.dom);
    ariaTok += a;
    domTok += d;
    ariaChars += p.aria.length;
    domChars += p.dom.length;
    cases.push({ id: `aria/${p.name}`, ariaTokens: a, domTokens: d, ratio: round(a / d) });
  }
  const ariaTokenRatio = ratio(ariaTok, domTok);
  const recallMin = Math.min(...Object.values(recallByKind), errors ? 0 : 1);
  const metrics: Record<string, number> = {
    ...Object.fromEntries(Object.entries(recallByKind).map(([k, v]) => [`recall.${k}`, round(v)])),
    recallMin: round(recallMin),
    spanRecall: ratio(spans, spanTotal),
    tableCellAccuracy: ratio(cellsCorrect, cellsTotal),
    orderCorrect: ratio(orderCorrect, orderTotal),
    scannedCorrect: ratio(scannedCorrect, fixtures.length),
    metadataCorrect: ratio(metaCorrect, metaTotal),
    capsRespected: ratio(caps.filter((c) => c.ok).length, caps.length),
    crawlMarkdownOk: ratio(crawlOk, fixtures.length),
    needleFound: ratio(needleOk, needleTotal),
    ariaTokenRatio,
    ariaCharRatio: ratio(ariaChars, domChars),
    ariaPages: snaps.pages.length,
    targetsMet: recallMin >= TARGET_RECALL && ariaTokenRatio <= TARGET_ARIA_RATIO ? 1 : 0,
    errors,
  };
  cases.push({ id: "aria/capturedWith", ...snaps.capturedWith });
  return { name: "documents", metrics, cases, durationMs: Math.round(performance.now() - t0) };
}

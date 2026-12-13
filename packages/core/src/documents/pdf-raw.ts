/**
 * Raw PDF text extraction (positions per text run, image counts per page) via
 * unpdf's bundled PDF.js, run in a terminable worker thread when possible.
 *
 * `rawPdfExtract` is serialized with `Function.prototype.toString()` into an eval'd
 * worker, so it must stay self-contained: no imports, no module-scope references,
 * only its arguments. The worker loads unpdf by absolute file URL, which works the
 * same under tsx, vitest and the esbuild-bundled server (where unpdf stays an
 * external package in node_modules).
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { DocumentError } from "./types.js";

export interface RawPdfItem { s: string; x: number; y: number; w: number; h: number }
export interface RawPdfPage { width: number; height: number; items: RawPdfItem[]; images: number }
export interface RawPdf {
  numPages: number;
  title?: string;
  author?: string;
  pages: RawPdfPage[];
  timedOut: boolean;
}
export interface RawPdfOptions { maxPages: number; deadline: number }

/* eslint-disable @typescript-eslint/no-explicit-any */
export async function rawPdfExtract(unpdf: any, data: Uint8Array, opts: RawPdfOptions): Promise<RawPdf> {
  const pdf = await unpdf.getDocumentProxy(data, {
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: false,
    verbosity: 0,
  });
  try {
    const pdfjs = await unpdf.getResolvedPDFJS();
    const OPS = pdfjs.OPS || {};
    const imageOps = new Set(
      [OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject,
        OPS.paintImageXObjectRepeat, OPS.paintInlineImageXObjectGroup, OPS.paintJpegXObject]
        .filter((v) => typeof v === "number"),
    );
    let title: string | undefined;
    let author: string | undefined;
    try {
      const meta = await pdf.getMetadata();
      const info = (meta && meta.info) || {};
      if (typeof info.Title === "string" && info.Title.trim()) title = info.Title.trim();
      if (typeof info.Author === "string" && info.Author.trim()) author = info.Author.trim();
    } catch {
      // Metadata is optional.
    }
    const pages: RawPdfPage[] = [];
    let timedOut = false;
    const n = Math.min(pdf.numPages, opts.maxPages);
    for (let i = 1; i <= n; i++) {
      if (Date.now() > opts.deadline) { timedOut = true; break; }
      const page = await pdf.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      const items: RawPdfItem[] = [];
      for (const it of tc.items) {
        if (!it || typeof it.str !== "string" || !it.transform) continue;
        const t = it.transform;
        const h = Math.abs(t[3]) || Math.abs(t[0]) || it.height || 10;
        items.push({ s: it.str, x: t[4], y: t[5], w: it.width || 0, h });
      }
      let images = 0;
      const chars = items.reduce((a, it) => a + it.s.trim().length, 0);
      if (chars < 40) {
        try {
          const ops = await page.getOperatorList();
          for (const fn of ops.fnArray) if (imageOps.has(fn)) images++;
        } catch {
          // An unreadable operator list just leaves the count at 0.
        }
      }
      pages.push({ width: vp.width, height: vp.height, items, images });
      try { page.cleanup(); } catch { /* best effort */ }
    }
    return { numPages: pdf.numPages, title, author, pages, timedOut };
  } finally {
    try { await pdf.destroy(); } catch { /* best effort */ }
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

let unpdfUrl: string | null | undefined;

/** Absolute file URL of unpdf's entry, resolved from this module's location. */
export function resolveUnpdfUrl(): string | null {
  if (unpdfUrl !== undefined) return unpdfUrl;
  unpdfUrl = null;
  try {
    const resolve = (import.meta as { resolve?: (s: string) => string }).resolve;
    const r = resolve?.("unpdf");
    if (typeof r === "string" && r.startsWith("file:")) return (unpdfUrl = r);
  } catch {
    // fall through to a node_modules walk
  }
  try {
    const req = createRequire(import.meta.url);
    for (const dir of req.resolve.paths("unpdf") ?? []) {
      const p = join(dir, "unpdf", "dist", "index.mjs");
      if (existsSync(p)) return (unpdfUrl = pathToFileURL(p).href);
    }
  } catch {
    // unresolved
  }
  return unpdfUrl;
}

const WORKER_SOURCE = (fnSource: string): string => `
const { parentPort, workerData } = require("node:worker_threads");
var __name = (f) => f;
const extract = (${fnSource});
import(workerData.unpdfUrl)
  .then((m) => extract(m, workerData.data, workerData.opts))
  .then((result) => parentPort.postMessage({ ok: true, result }),
        (e) => parentPort.postMessage({ ok: false, name: e && e.name, error: String((e && e.message) || e) }));
`;

function mapError(name: string | undefined, message: string): DocumentError {
  if (name === "PasswordException" || /password/i.test(message)) {
    return new DocumentError("PDF is encrypted (password required)", "ENCRYPTED");
  }
  return new DocumentError(`PDF could not be parsed: ${message}`, "CORRUPT");
}

/**
 * Extract raw PDF content. With `worker`, parsing runs in a worker thread capped in
 * memory and terminated when `timeoutMs` passes, so a hostile file cannot hang or
 * exhaust the server. Without a worker (or if one cannot start), it runs in-process
 * under a promise timeout.
 */
export async function extractRawPdf(
  data: Uint8Array,
  opts: { maxPages: number; timeoutMs: number; worker: boolean; maxMemoryMb?: number },
): Promise<RawPdf> {
  const deadline = Date.now() + opts.timeoutMs;
  const rawOpts: RawPdfOptions = { maxPages: opts.maxPages, deadline };
  const url = resolveUnpdfUrl();
  if (opts.worker && url) {
    const viaWorker = await new Promise<RawPdf | "unavailable">((resolve, reject) => {
      let settled = false;
      let worker: Worker;
      try {
        worker = new Worker(WORKER_SOURCE(rawPdfExtract.toString()), {
          eval: true,
          workerData: { unpdfUrl: url, data, opts: rawOpts },
          resourceLimits: { maxOldGenerationSizeMb: opts.maxMemoryMb ?? 512 },
          stdout: true,
          stderr: true,
        });
      } catch {
        resolve("unavailable");
        return;
      }
      // Hard cap: a little past the cooperative deadline so a partial result can land.
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        void worker.terminate();
        reject(new DocumentError(`PDF parse timeout (exceeded ${opts.timeoutMs} ms)`, "TIMEOUT"));
      }, opts.timeoutMs + 1_500);
      timer.unref?.();
      worker.on("message", (m: { ok: boolean; result?: RawPdf; error?: string; name?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void worker.terminate();
        if (m.ok && m.result) resolve(m.result);
        else reject(mapError(m.name, m.error ?? "unknown error"));
      });
      worker.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const msg = err instanceof Error ? err.message : String(err);
        if (/ERR_WORKER_OUT_OF_MEMORY|heap/i.test(`${(err as { code?: string }).code ?? ""} ${msg}`)) {
          reject(new DocumentError("PDF parse exceeded the memory cap", "TOO_LARGE"));
        } else {
          reject(mapError((err as Error).name, msg));
        }
      });
      worker.on("exit", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new DocumentError(`PDF parser exited (code ${code})`, "CORRUPT"));
      });
    });
    if (viaWorker !== "unavailable") return viaWorker;
  }
  const unpdf = await import("unpdf");
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      rawPdfExtract(unpdf, data, rawOpts).catch((e: Error) => { throw mapError(e?.name, e?.message ?? String(e)); }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DocumentError(`PDF parse timeout (exceeded ${opts.timeoutMs} ms)`, "TIMEOUT")), opts.timeoutMs + 1_500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

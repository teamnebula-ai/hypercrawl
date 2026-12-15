/**
 * Office parsing (DOCX/XLSX/PPTX and legacy DOC/XLS/PPT) isolated in a worker
 * thread, like PDF parsing: the worker has a heap cap and is terminated when the
 * parse budget passes, so a hostile file cannot hang or exhaust the server.
 *
 * The worker imports office-parse by file URL:
 * - the esbuild server bundle ships `office-parse.mjs` next to `serve.mjs`
 *   (deploy/build-serve.mjs builds it as a second entry point);
 * - from source (tsx, vitest), it imports `office-parse.ts` after registering tsx's
 *   ESM loader inside the worker.
 * When neither can load, or `worker` is off, parsing runs in-process under the
 * cooperative deadline (the previous behaviour).
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { OoxmlResult } from "./docx.js";
import { parseOffice, type OfficeLimits } from "./office-parse.js";
import { DocumentError, type OfficeKind } from "./types.js";

export interface OfficeIsolation {
  /** Override the worker entry (tests point it at hanging / allocating doubles). */
  workerModuleUrl?: string;
  /** Worker heap cap (MB). Default 512. */
  maxMemoryMb?: number;
}

export interface OfficeParse {
  result: OoxmlResult;
  via: "worker" | "in-process";
}

let tsxUrl: string | null | undefined;

/** tsx's ESM register API, resolved from node_modules (dev/test only). */
function resolveTsxUrl(): string | null {
  if (tsxUrl !== undefined) return tsxUrl;
  tsxUrl = null;
  try {
    const req = createRequire(import.meta.url);
    for (const dir of req.resolve.paths("tsx") ?? []) {
      const p = join(dir, "tsx", "dist", "esm", "api", "index.mjs");
      if (existsSync(p)) return (tsxUrl = pathToFileURL(p).href);
    }
  } catch {
    // unresolved
  }
  return tsxUrl;
}

/** The worker entry for this build: the bundled .mjs sibling, else the .ts source. */
export function resolveOfficeWorkerUrl(): { url: string; needsTsx: boolean } | null {
  try {
    const bundled = new URL("./office-parse.mjs", import.meta.url);
    if (existsSync(fileURLToPath(bundled))) return { url: bundled.href, needsTsx: false };
    const source = new URL("./office-parse.ts", import.meta.url);
    if (existsSync(fileURLToPath(source))) return { url: source.href, needsTsx: true };
  } catch {
    // not a file: URL (unusual loaders)
  }
  return null;
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  let mod;
  try {
    if (workerData.tsxUrl) (await import(workerData.tsxUrl)).register();
    mod = await import(workerData.moduleUrl);
  } catch (e) {
    parentPort.postMessage({ ok: false, stage: "load", error: String((e && e.message) || e) });
    return;
  }
  try {
    parentPort.postMessage({ ok: true, result: mod.parseOffice(workerData.kind, workerData.bytes, workerData.lim) });
  } catch (e) {
    parentPort.postMessage({ ok: false, stage: "parse", code: e && e.code, error: String((e && e.message) || e) });
  }
})();
`;

const CODES = new Set(["TOO_LARGE", "TIMEOUT", "CORRUPT", "UNSUPPORTED", "ENCRYPTED"]);

/**
 * Parse an Office document, in a worker when `lim.worker` is set and one can start.
 * Throws DocumentError (TIMEOUT when the worker had to be killed, TOO_LARGE past
 * the memory cap, else the parser's own code).
 */
export async function parseOfficeIsolated(
  kind: OfficeKind,
  bytes: Uint8Array,
  lim: OfficeLimits & { worker: boolean },
  iso: OfficeIsolation = {},
): Promise<OfficeParse> {
  const plain: OfficeLimits = {
    maxBytes: lim.maxBytes, maxPages: lim.maxPages, timeoutMs: lim.timeoutMs,
    maxSheetRows: lim.maxSheetRows, maxSheetCols: lim.maxSheetCols,
  };
  const entry = iso.workerModuleUrl
    ? { url: iso.workerModuleUrl, needsTsx: iso.workerModuleUrl.endsWith(".ts") }
    : resolveOfficeWorkerUrl();
  const tsx = entry?.needsTsx ? resolveTsxUrl() : null;
  if (lim.worker && entry && (!entry.needsTsx || tsx)) {
    const got = await new Promise<OoxmlResult | "unavailable">((resolve, reject) => {
      let settled = false;
      let worker: Worker;
      try {
        worker = new Worker(WORKER_SOURCE, {
          eval: true,
          workerData: { moduleUrl: entry.url, tsxUrl: tsx, kind, bytes, lim: plain },
          resourceLimits: { maxOldGenerationSizeMb: iso.maxMemoryMb ?? 512 },
          stdout: true,
          stderr: true,
        });
      } catch {
        resolve("unavailable");
        return;
      }
      const done = () => { settled = true; clearTimeout(timer); void worker.terminate(); };
      // Hard cap, a little past the cooperative deadline so a partial result can land.
      // Loading tsx from source costs time on a cold worker, so dev runs get extra slack.
      const timer = setTimeout(() => {
        if (settled) return;
        done();
        reject(new DocumentError(`${kind.toUpperCase()} parse timeout (exceeded ${lim.timeoutMs} ms)`, "TIMEOUT"));
      }, lim.timeoutMs + 1_500 + (tsx ? 3_000 : 0));
      timer.unref?.();
      worker.on("message", (m: { ok: boolean; result?: OoxmlResult; stage?: string; code?: string; error?: string }) => {
        if (settled) return;
        done();
        if (m.ok && m.result) resolve(m.result);
        else if (m.stage === "load") resolve("unavailable");
        else reject(new DocumentError(m.error ?? "office parse failed", (CODES.has(m.code ?? "") ? m.code : "CORRUPT") as DocumentError["code"]));
      });
      worker.on("error", (err) => {
        if (settled) return;
        done();
        const msg = err instanceof Error ? err.message : String(err);
        if (/ERR_WORKER_OUT_OF_MEMORY|heap/i.test(`${(err as { code?: string }).code ?? ""} ${msg}`)) {
          reject(new DocumentError(`${kind.toUpperCase()} parse exceeded the memory cap`, "TOO_LARGE"));
        } else {
          reject(new DocumentError(`${kind.toUpperCase()} could not be parsed: ${msg}`, "CORRUPT"));
        }
      });
      worker.on("exit", (code) => {
        if (settled) return;
        done();
        reject(new DocumentError(`${kind.toUpperCase()} parser exited (code ${code})`, "CORRUPT"));
      });
    });
    if (got !== "unavailable") return { result: got, via: "worker" };
  }
  return { result: parseOffice(kind, bytes, plain), via: "in-process" };
}

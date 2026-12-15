/**
 * OCR for image-only (scanned) PDF pages. Off by default (HYPERCRAWL_DOC_OCR=1).
 *
 * The page image comes out of PDF.js already decoded (see pdf-raw.ts), as 8-bit
 * grey pixels; it is wrapped in a PNG and recognised by tesseract.js, which runs
 * Tesseract as WebAssembly in its own worker thread (terminated on timeout).
 *
 * tesseract.js is an optional dependency, loaded lazily. Language data is only ever
 * read from disk (HYPERCRAWL_DOC_OCR_LANG_PATH, else the installed
 * `@tesseract.js-data/<lang>` package): nothing is downloaded at run time. Without
 * either, OCR reports itself unavailable and the page stays "scanned, no text".
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

export interface OcrImage {
  /** 1-based page number. */
  page: number;
  width: number;
  height: number;
  /** width * height bytes, 0 = black, 255 = white. */
  gray: Uint8Array;
}

export interface OcrPageText { page: number; text: string }

export interface OcrOptions {
  lang: string;
  langPath?: string;
  /** Epoch ms after which recognition stops (pages not reached are left out). */
  deadline: number;
}

export interface OcrEngine {
  recognize(images: OcrImage[], opts: OcrOptions): Promise<OcrPageText[]>;
}

export class OcrUnavailableError extends Error {}

/** A greyscale, 8-bit, non-interlaced PNG of the given pixels. */
export function encodePng(width: number, height: number, gray: Uint8Array): Buffer {
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0; // filter: none
    raw.set(gray.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // colour type: greyscale
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * The directory holding `<lang>.traineddata[.gz]` for every language in `lang`
 * ("eng+deu"), and whether the files are gzipped; null when any is missing.
 */
export function resolveLangData(lang: string, langPath?: string): { dir: string; gzip: boolean } | null {
  const langs = lang.split("+").filter(Boolean);
  if (langs.length === 0) return null;
  const has = (dir: string, gz: boolean) => langs.every((l) => existsSync(join(dir, `${l}.traineddata${gz ? ".gz" : ""}`)));
  const pick = (dir: string) => (has(dir, false) ? { dir, gzip: false } : has(dir, true) ? { dir, gzip: true } : null);
  if (langPath) return pick(langPath);
  // One installed data package per language; they must share a directory layout.
  try {
    const req = createRequire(import.meta.url);
    const first = langs[0]!;
    const pkg = dirname(req.resolve(`@tesseract.js-data/${first}/package.json`));
    const dir = join(pkg, "4.0.0");
    if (langs.length === 1) return pick(dir);
    // Several languages: they must sit in one directory; the per-package layout does not.
    return null;
  } catch {
    return null;
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
async function loadTesseract(): Promise<any> {
  try {
    const name = "tesseract.js";
    return await import(name);
  } catch {
    throw new OcrUnavailableError("OCR needs the optional tesseract.js package (npm install tesseract.js)");
  }
}

/** True when OCR can run for `lang` on this machine: tesseract.js and local language data. */
export async function ocrAvailable(lang = "eng", langPath?: string): Promise<boolean> {
  if (!resolveLangData(lang, langPath)) return false;
  try {
    await loadTesseract();
    return true;
  } catch {
    return false;
  }
}

/** tesseract.js, one worker per document, terminated when the deadline passes. */
export const tesseractEngine: OcrEngine = {
  async recognize(images, opts) {
    if (images.length === 0) return [];
    const data = resolveLangData(opts.lang, opts.langPath);
    if (!data) {
      throw new OcrUnavailableError(`no OCR language data for "${opts.lang}" (set HYPERCRAWL_DOC_OCR_LANG_PATH or install @tesseract.js-data/${opts.lang.split("+")[0]})`);
    }
    const mod = await loadTesseract();
    const createWorker = mod.createWorker ?? mod.default?.createWorker;
    const out: OcrPageText[] = [];
    let timer: NodeJS.Timeout | undefined;
    let worker: any;
    const timeLeft = () => opts.deadline - Date.now();
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("OCR time budget exhausted")), Math.max(1, timeLeft()));
      timer.unref?.();
    });
    expired.catch(() => {});
    try {
      worker = await Promise.race([
        createWorker(opts.lang, 1, {
          langPath: data.dir,
          gzip: data.gzip,
          cacheMethod: "none",
          logger: () => {},
          errorHandler: () => {},
        }),
        expired,
      ]);
      for (const img of images) {
        if (timeLeft() <= 0) break;
        const r = await Promise.race([worker.recognize(encodePng(img.width, img.height, img.gray)), expired]);
        out.push({ page: img.page, text: String(r?.data?.text ?? "") });
      }
    } catch (err) {
      if (out.length === 0 && !/time budget/.test((err as Error).message)) throw err;
    } finally {
      clearTimeout(timer);
      try { await worker?.terminate(); } catch { /* best effort */ }
    }
    return out;
  },
};
/* eslint-enable @typescript-eslint/no-explicit-any */

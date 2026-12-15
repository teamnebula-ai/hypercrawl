/**
 * Content wait: before a rendered page is captured as an empty body or an application shell,
 * give its JavaScript a bounded chance to produce the content.
 *
 * The capture navigates with `domcontentloaded`. Many client-rendered pages (job boards, package
 * registries, music and map apps) have no text at that moment and fill in 0.5–3 s later, so the
 * crawl used to answer EMPTY or APP_SHELL for a page that was about to render. The challenge
 * waiter only covers tiny stubs (its shell rule needs a short document), not a shell that ships
 * tens of KB of head markup.
 *
 * Only a page whose current DOM would be refused as empty or as an app shell pays: one text
 * probe and, when that text is short, one classification. Content pages, sign-in walls and bot
 * blocks are captured at once. While waiting, the visible text of the main region is polled until
 * it has stopped changing for `stableMs` and the page no longer reads as a shell, or the bound
 * is reached. Switched by HYPERCRAWL_CONTENT_WAIT (see {@link contentWaitEnabled}).
 */
import { htmlToMarkdown } from "./markdown.js";
import { classifyPage } from "./page-class.js";

/** The page surface the wait needs (Playwright and Puppeteer pages both satisfy it). */
export interface ContentWaitPage {
  content(): Promise<string>;
  evaluate(expression: string): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
}

export interface ContentWaitOptions {
  /** The page URL (a login URL is never an auth wall to the classifier). */
  url?: string;
  /** Longest wait (ms). Default HYPERCRAWL_CONTENT_WAIT_MS (8000). */
  maxMs?: number;
  /** Text unchanged this long counts as settled (ms, default 750). */
  stableMs?: number;
  /** Poll interval (ms, default 250). */
  intervalMs?: number;
  /** Absolute time the wait must end by (the render's own timeout), when known. */
  deadlineAt?: number;
  now?: () => number;
}

export interface ContentWaitResult {
  /** "content" (no wait needed), "filled" (content appeared), "timeout" (bound reached). */
  outcome: "content" | "filled" | "timeout";
  waitedMs: number;
}

/**
 * At or above this much visible body text the page classifier cannot call a page an app shell
 * (under 200 characters) or empty (thin pages under 400), so the classifier is skipped.
 */
const QUICK_CONTENT_CHARS = 400;
const DEFAULT_MAX_MS = 8_000;
const DEFAULT_STABLE_MS = 750;
const DEFAULT_INTERVAL_MS = 250;
/** Change smaller than this share of the text (a clock, a counter) still counts as stable. */
const STABLE_TOLERANCE = 0.02;

const ON = new Set(["1", "true", "yes", "on"]);

/** HYPERCRAWL_CONTENT_WAIT: off unless set to 1/true/yes/on. */
export function contentWaitEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return ON.has(env.HYPERCRAWL_CONTENT_WAIT?.trim().toLowerCase() ?? "");
}

/** HYPERCRAWL_CONTENT_WAIT_MS: the longest content wait (ms). */
export function contentWaitMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.HYPERCRAWL_CONTENT_WAIT_MS);
  return Number.isFinite(n) && n >= 0 && env.HYPERCRAWL_CONTENT_WAIT_MS?.trim() ? n : DEFAULT_MAX_MS;
}

/**
 * True when a rendered DOM would be refused as an empty body or an application shell: the
 * page classifier says app-shell or empty, or there is no markdown at all. Sign-in walls and
 * bot blocks are not waited on: they are the answer.
 */
export function needsContentWait(html: string, url?: string): boolean {
  const cls = classifyPage(html, undefined, { rendered: true, ...(url ? { url } : {}) }).class;
  if (cls === "app-shell" || cls === "empty") return true;
  if (cls !== "content") return false;
  return htmlToMarkdown(html).trim() === "";
}

/**
 * Visible text length of the main region (main / [role=main] / article, else the body) and of
 * the whole body.
 */
const TEXT_LENGTHS = `(() => {
  const body = document.body;
  if (!body) return [0, 0];
  const all = (body.innerText || '').trim().length;
  const main = document.querySelector('main, [role="main"], article');
  const m = main ? (main.innerText || '').trim().length : 0;
  return [m > 0 ? m : all, all];
})()`;

async function textLengths(page: ContentWaitPage): Promise<{ main: number; body: number } | null> {
  try {
    const v = await page.evaluate(TEXT_LENGTHS);
    return Array.isArray(v) && typeof v[0] === "number" && typeof v[1] === "number" ? { main: v[0], body: v[1] } : null;
  } catch {
    return null; // navigating, or the context went away
  }
}

async function textLength(page: ContentWaitPage): Promise<number | null> {
  return (await textLengths(page))?.main ?? null;
}

async function readHtml(page: ContentWaitPage): Promise<string | null> {
  try {
    return await page.content();
  } catch {
    return null;
  }
}

/** Wait (bounded) for main-content text to appear and settle on a page that is still a shell. */
export async function waitForMainContent(page: ContentWaitPage, opts: ContentWaitOptions = {}): Promise<ContentWaitResult> {
  const now = opts.now ?? Date.now;
  const start = now();
  const lengths = await textLengths(page);
  if (lengths !== null && lengths.body >= QUICK_CONTENT_CHARS) return { outcome: "content", waitedMs: 0 };
  const first = lengths?.main ?? null;
  const html = await readHtml(page);
  if (html !== null && !needsContentWait(html, opts.url)) return { outcome: "content", waitedMs: 0 };

  const maxMs = opts.maxMs ?? contentWaitMs();
  const end = Math.min(start + maxMs, opts.deadlineAt ?? Infinity);
  const stableMs = opts.stableMs ?? DEFAULT_STABLE_MS;
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  let last = first ?? 0;
  let lastChange = now();
  let checkedAt = -1;
  while (now() + intervalMs <= end) {
    await page.waitForTimeout(intervalMs);
    const len = await textLength(page);
    if (len === null) {
      lastChange = now();
      continue;
    }
    if (Math.abs(len - last) > Math.max(1, last * STABLE_TOLERANCE)) {
      last = len;
      lastChange = now();
      continue;
    }
    if (len === 0 || now() - lastChange < stableMs || checkedAt === last) continue;
    // Settled: is it still a shell? Classify once per settled text length.
    checkedAt = last;
    const h = await readHtml(page);
    if (h !== null && !needsContentWait(h, opts.url)) return { outcome: "filled", waitedMs: now() - start };
  }
  return { outcome: "timeout", waitedMs: now() - start };
}

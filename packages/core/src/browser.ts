import { chromium, type Browser, type LaunchOptions, type Page } from "playwright";

/**
 * Structural shape of a Playwright storageState (authed session).
 * Defined locally so core never depends on cli for the cookie/session types.
 */
export interface StorageState {
  cookies: unknown[];
  origins: unknown[];
}

// Chromium's default headless User-Agent contains "HeadlessChrome", which common
// WAFs/bot filters reject outright (e.g. Cal eProcure returns HTTP 403). Present
// a realistic desktop-Chrome UA by default so ordinary public pages load.
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/**
 * A single interactive step performed after the page loads, before its HTML is
 * captured. Enables crawling SPA/search portals (e.g. Cal eProcure) that only
 * render results after a click or form submit.
 */
export type CrawlAction =
  | { type: "click"; selector: string; timeoutMs?: number }
  | { type: "fill"; selector: string; value: string; timeoutMs?: number }
  | { type: "waitForSelector"; selector: string; timeoutMs?: number }
  | { type: "waitForTimeout"; ms: number };

/** Minimal page surface the action runner needs (Playwright's Page satisfies it). */
export interface ActionablePage {
  click(selector: string, opts?: { timeout?: number }): Promise<void>;
  fill(selector: string, value: string, opts?: { timeout?: number }): Promise<void>;
  waitForSelector(selector: string, opts?: { timeout?: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
}

/** Run interactive steps in order. Each step propagates its error (fail-fast). */
export async function runActions(page: ActionablePage, actions: CrawlAction[]): Promise<void> {
  for (const a of actions) {
    switch (a.type) {
      case "click":
        await page.click(a.selector, { timeout: a.timeoutMs ?? 10000 });
        break;
      case "fill":
        await page.fill(a.selector, a.value, { timeout: a.timeoutMs ?? 10000 });
        break;
      case "waitForSelector":
        await page.waitForSelector(a.selector, { timeout: a.timeoutMs ?? 15000 });
        break;
      case "waitForTimeout":
        await page.waitForTimeout(a.ms);
        break;
    }
  }
}

export interface FetchOptions {
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  timeoutMs?: number;
  launch?: LaunchOptions;
  /** When provided, the page runs in a context seeded with this authed session. */
  storageState?: StorageState;
  /** Override the default realistic User-Agent (e.g. to spoof a specific client). */
  userAgent?: string;
  /** Interactive steps to run after load, before capturing HTML (click/fill/wait). */
  actions?: CrawlAction[];
  /**
   * Inject a pre-constructed Browser (e.g. a fake in tests). When omitted, a real
   * chromium browser is launched and closed automatically.
   */
  browser?: Browser;
}

export async function withBrowser<T>(fn: (b: Browser) => Promise<T>, launch?: LaunchOptions): Promise<T> {
  const browser = await chromium.launch({ headless: true, ...launch });
  try {
    return await fn(browser);
  } finally {
    await browser.close();
  }
}

// Open a realistic context, navigate, run any interactive actions, then hand the
// live page to `capture`. Centralizes UA/session/action setup so single-page and
// paginated fetches share one code path.
async function withContextPage<T>(
  browser: Browser,
  url: string,
  opts: FetchOptions,
  capture: (page: Page) => Promise<T>,
): Promise<T> {
  const goto = {
    waitUntil: opts.waitUntil ?? ("domcontentloaded" as const),
    timeout: opts.timeoutMs ?? 30000,
  };

  // Always run in a context with a realistic UA + headers (defeats naive WAF/bot
  // blocks). storageState is merged in when an authed session is supplied. The
  // public StorageState type is structural; cast to Playwright's strict options
  // only at this boundary.
  const contextOpts = {
    userAgent: opts.userAgent ?? DEFAULT_USER_AGENT,
    locale: "en-US",
    viewport: { width: 1366, height: 900 },
    extraHTTPHeaders: { "Accept-Language": "en-US,en;q=0.9" },
    ...(opts.storageState ? { storageState: opts.storageState } : {}),
  } as Parameters<Browser["newContext"]>[0];
  const context = await browser.newContext(contextOpts);
  try {
    const page = await context.newPage();
    await page.goto(url, goto);
    if (opts.actions?.length) {
      await runActions(page as unknown as ActionablePage, opts.actions);
    }
    return await capture(page);
  } finally {
    await context.close();
  }
}

export async function fetchRenderedHtml(url: string, opts: FetchOptions = {}): Promise<string> {
  const run = (browser: Browser) => withContextPage(browser, url, opts, (page) => page.content());
  return opts.browser ? run(opts.browser) : withBrowser(run, opts.launch);
}

/** How to walk a multi-page result set (e.g. a PrimeFaces/PeopleSoft paginator). */
export interface PaginateOptions {
  /** Selector for the "next page" control. */
  nextSelector: string;
  /** Hard cap on pages collected (default 10). */
  maxPages?: number;
  /** Pause after each next-click to let the page settle (ms, default 3000). */
  waitMs?: number;
}

/**
 * Collect content across pages: capture, then while there is a next page and the
 * cap is not hit, advance and capture again. Pure (no browser dependency) so the
 * loop logic is unit-testable; the real fetch wires Playwright calls into the
 * callbacks.
 */
export async function collectPages(
  capture: () => Promise<string>,
  hasNext: () => Promise<boolean>,
  advance: () => Promise<void>,
  maxPages = 10,
): Promise<string[]> {
  const limit = Math.max(1, maxPages);
  const pages: string[] = [];
  for (let i = 0; i < limit; i++) {
    pages.push(await capture());
    if (i === limit - 1) break;
    if (!(await hasNext())) break;
    await advance();
  }
  return pages;
}

/** Like fetchRenderedHtml but walks a paginator, returning one HTML string per page. */
export async function fetchRenderedPages(
  url: string,
  opts: FetchOptions & { paginate: PaginateOptions },
): Promise<string[]> {
  const { nextSelector, maxPages = 10, waitMs = 3000 } = opts.paginate;
  const run = (browser: Browser) =>
    withContextPage(browser, url, opts, async (page) => {
      const next = () => page.locator(nextSelector).first();
      const hasNext = async (): Promise<boolean> => {
        if ((await next().count()) === 0) return false;
        if (!(await next().isVisible().catch(() => false))) return false;
        return !(await next().isDisabled().catch(() => false));
      };
      const advance = async (): Promise<void> => {
        await next().click();
        await page.waitForTimeout(waitMs);
      };
      return collectPages(() => page.content(), hasNext, advance, maxPages);
    });
  return opts.browser ? run(opts.browser) : withBrowser(run, opts.launch);
}

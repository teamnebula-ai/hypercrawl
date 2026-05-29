import { chromium, type Browser, type LaunchOptions } from "playwright";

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

export interface FetchOptions {
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  timeoutMs?: number;
  launch?: LaunchOptions;
  /** When provided, the page runs in a context seeded with this authed session. */
  storageState?: StorageState;
  /** Override the default realistic User-Agent (e.g. to spoof a specific client). */
  userAgent?: string;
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

async function renderWith(browser: Browser, url: string, opts: FetchOptions): Promise<string> {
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
    return await page.content();
  } finally {
    await context.close();
  }
}

export async function fetchRenderedHtml(url: string, opts: FetchOptions = {}): Promise<string> {
  if (opts.browser) {
    return renderWith(opts.browser, url, opts);
  }
  return withBrowser((browser) => renderWith(browser, url, opts), opts.launch);
}

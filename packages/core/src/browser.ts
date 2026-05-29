import { chromium, type Browser, type LaunchOptions } from "playwright";

/**
 * Structural shape of a Playwright storageState (authed session).
 * Defined locally so core never depends on cli for the cookie/session types.
 */
export interface StorageState {
  cookies: unknown[];
  origins: unknown[];
}

export interface FetchOptions {
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  timeoutMs?: number;
  launch?: LaunchOptions;
  /** When provided, the page runs in a context seeded with this authed session. */
  storageState?: StorageState;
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

  if (opts.storageState) {
    // The public type is intentionally structural ({ cookies: unknown[]; origins: unknown[] });
    // cast to Playwright's strict newContext options only at this boundary.
    const contextOpts = { storageState: opts.storageState } as Parameters<Browser["newContext"]>[0];
    const context = await browser.newContext(contextOpts);
    try {
      const page = await context.newPage();
      await page.goto(url, goto);
      return await page.content();
    } finally {
      await context.close();
    }
  }

  const page = await browser.newPage();
  await page.goto(url, goto);
  return page.content();
}

export async function fetchRenderedHtml(url: string, opts: FetchOptions = {}): Promise<string> {
  if (opts.browser) {
    return renderWith(opts.browser, url, opts);
  }
  return withBrowser((browser) => renderWith(browser, url, opts), opts.launch);
}

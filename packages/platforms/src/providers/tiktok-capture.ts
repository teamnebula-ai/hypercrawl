/**
 * Path-B native capture loop (spec milestone 6, no-KYC path). Drives a REAL
 * browser to a page and returns the JSON body of the first network response whose
 * URL contains a marker — e.g. TikTok's `/api/post/item_list/`. The platform's own
 * JS signs that request inside the browser, so no signer is reverse-engineered;
 * the residential/mobile proxy (injected by the wiring, not here) supplies a clean
 * egress IP.
 *
 * Pure over a STRUCTURAL page surface (`CaptureablePage`) that a Playwright `Page`
 * satisfies as-is (`page.on("response", …)`, `page.goto`, `page.waitForTimeout`;
 * `response.url()`, `response.json()`), so the loop is unit-tested with a fake page
 * and no browser. The real page (with stealth + proxy) is built by the caller.
 */

export interface CapturedResponse {
  url(): string;
  json(): Promise<unknown>;
}

export interface CaptureablePage {
  on(event: "response", cb: (res: CapturedResponse) => void): void;
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
}

export interface CaptureOptions {
  /** Poll iterations after navigation (default 20). */
  tries?: number;
  /** Pause between polls, ms (default 1000). */
  intervalMs?: number;
  /** Navigation timeout, ms (default 90000). */
  gotoTimeoutMs?: number;
  /**
   * Called once per poll iteration to trigger LAZY XHRs — many SPAs (TikTok
   * included) only fire the data request on scroll, so the caller injects a
   * scroll here. Errors are swallowed. Omitted -> no nudging (navigation alone).
   */
  nudge?: () => Promise<void>;
  /** Told why navigation failed. Return true to stop polling a page that never loaded. */
  onNavError?: (err: unknown) => boolean;
  /**
   * CONTENT gate. When the URL matches, the response's JSON is accepted only if
   * this returns true — the way to pick the right response among several that
   * share a URL (Instagram/Facebook fire many `/api/graphql` calls; only one
   * carries the profile/media payload). Default: accept any parseable JSON.
   */
  accept?: (json: unknown) => boolean;
}

/**
 * `match` is a URL substring, or several separated by `|` when a platform serves
 * the same data under more than one request name (X renamed its profile
 * timeline query from UserTweets to UserOriginalsTimeline in October 2026).
 */
export function urlMatches(url: string, match: string): boolean {
  return match.split("|").some((part) => part.length > 0 && url.includes(part));
}

/**
 * Load the page and report whether to stop polling. A proxy that rejects its own
 * login does not fail navigation: Chromium loads a 407 page, so that is checked too.
 */
async function navigate(page: CaptureablePage, url: string, timeout: number, opts: CaptureOptions): Promise<boolean> {
  try {
    const res = (await page.goto(url, { waitUntil: "domcontentloaded", timeout })) as { status?: () => number } | null;
    if (res?.status?.() !== 407) return false;
    return opts.onNavError?.(new Error("proxy connection failed: it answered 407")) === true;
  } catch (err) {
    return opts.onNavError?.(err) === true;
  }
}

/**
 * Subscribe to responses, navigate, and resolve with the first JSON body whose
 * URL contains `matchUrlSubstring` — or null if none arrives within the budget.
 * Never throws: a navigation error or a non-JSON body degrades to null so the
 * provider falls through rather than failing the acquire ladder.
 */
export async function captureJsonAfterNavigate(
  page: CaptureablePage,
  navigateUrl: string,
  matchUrlSubstring: string,
  opts: CaptureOptions = {},
): Promise<unknown | null> {
  const { tries = 20, intervalMs = 1000, gotoTimeoutMs = 90_000 } = opts;
  let captured: unknown | null = null;

  page.on("response", (res) => {
    if (captured !== null) return;
    let url: string;
    try {
      url = res.url();
    } catch {
      return;
    }
    if (!urlMatches(url, matchUrlSubstring)) return;
    // Skip empty bodies: an anti-bot layer (TikTok) can answer 200 with an EMPTY
    // body until the page's own JS establishes its token, so res.json() throws
    // "Unexpected end of JSON input" — swallow and keep polling for a full one.
    void res
      .json()
      .then((j) => {
        if (captured !== null) return;
        if (opts.accept && !opts.accept(j)) return; // content gate — skip non-payload responses
        captured = j;
      })
      .catch(() => {});
  });

  const gaveUp = await navigate(page, navigateUrl, gotoTimeoutMs, opts);
  for (let i = 0; i < tries && captured === null && !gaveUp; i++) {
    if (opts.nudge) await opts.nudge().catch(() => {});
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return captured;
}

/**
 * Multi-page variant of {@link captureJsonAfterNavigate}: collects UP TO `maxPages`
 * matching JSON bodies (the existing function returns only the first). While nudging,
 * scrolling fires successive item_list/graphql pages, so each scroll's response is
 * captured in arrival order. Empty or non-JSON bodies are skipped the same way; the
 * optional `accept` content gate still applies to every candidate. Never throws —
 * returns whatever accumulated (possibly `[]`).
 */
export async function captureAllJsonAfterNavigate(
  page: CaptureablePage,
  navigateUrl: string,
  matchUrlSubstring: string,
  opts: CaptureOptions & { maxPages?: number } = {},
): Promise<unknown[]> {
  const { tries = 20, intervalMs = 1000, gotoTimeoutMs = 90_000, maxPages = 10 } = opts;
  const captured: unknown[] = [];

  page.on("response", (res) => {
    if (captured.length >= maxPages) return;
    let url: string;
    try {
      url = res.url();
    } catch {
      return;
    }
    if (!urlMatches(url, matchUrlSubstring)) return;
    // Same skip-empty-bodies rationale as captureJsonAfterNavigate: a non-JSON or
    // empty body throws on res.json() — swallow and keep collecting the rest.
    void res
      .json()
      .then((j) => {
        if (captured.length >= maxPages) return;
        if (opts.accept && !opts.accept(j)) return; // content gate — skip non-payload responses
        captured.push(j);
      })
      .catch(() => {});
  });

  const gaveUp = await navigate(page, navigateUrl, gotoTimeoutMs, opts);
  for (let i = 0; i < tries && captured.length < maxPages && !gaveUp; i++) {
    if (opts.nudge) await opts.nudge().catch(() => {});
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return captured;
}

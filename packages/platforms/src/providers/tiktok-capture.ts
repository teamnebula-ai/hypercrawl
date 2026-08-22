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
  /**
   * CONTENT gate. When the URL matches, the response's JSON is accepted only if
   * this returns true — the way to pick the right response among several that
   * share a URL (Instagram/Facebook fire many `/api/graphql` calls; only one
   * carries the profile/media payload). Default: accept any parseable JSON.
   */
  accept?: (json: unknown) => boolean;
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
    if (!url.includes(matchUrlSubstring)) return;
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

  await page.goto(navigateUrl, { waitUntil: "domcontentloaded", timeout: gotoTimeoutMs }).catch(() => {});
  for (let i = 0; i < tries && captured === null; i++) {
    if (opts.nudge) await opts.nudge().catch(() => {});
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return captured;
}

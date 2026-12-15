/**
 * Network capture + data-API discovery. Load a page ONCE under the browser while
 * recording every JSON/GraphQL XHR/fetch response, then identify which response
 * actually carried the target data. This is the learning pass that feeds Layer 3
 * (API replay).
 *
 * Everything here is structural so it stays unit-testable WITHOUT a real browser:
 * Playwright's Page satisfies ResponseEmitter and its Response satisfies
 * ResponseLike, but the logic only ever sees the minimal surfaces below, so tests
 * drive it with fakes that emit synthetic responses.
 */

/** Minimal Playwright Response surface the recorder reads (Playwright's Response satisfies it). */
export interface ResponseLike {
  url(): string;
  status(): number;
  request(): {
    method(): string;
    resourceType?: () => string;
    headers?: () => Record<string, string>;
    postData?: () => string | null | undefined;
  };
  headers(): Record<string, string>;
  json(): Promise<unknown>;
}

/** Minimal event surface for "response" events (Playwright's Page satisfies it). */
export interface ResponseEmitter {
  on(event: "response", handler: (res: ResponseLike) => void): void;
  off?(event: "response", handler: (res: ResponseLike) => void): void;
}

/** A single recorded response whose JSON body was successfully parsed. */
export interface CapturedResponse {
  url: string;
  method: string;
  status: number;
  contentType: string;
  resourceType?: string;
  body: unknown;
  /** Request headers as sent (when the browser exposes them). Used to learn a replay template. */
  requestHeaders?: Record<string, string>;
  /** Request body (POST data) as sent, when any. */
  requestBody?: string;
}

export interface NetworkRecorder {
  captured: CapturedResponse[];
  /** Detach the handler and await any in-flight json() parses so reads are deterministic. */
  stop(): Promise<void>;
}

/** A captured response originates from a real data API only if it's a JSON-ish body. */
function isJsonContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return ct.includes("application/json") || ct.includes("graphql");
}

/**
 * Register a "response" handler that, for every JSON/GraphQL response with status
 * < 400, awaits res.json() (guarded) and pushes a CapturedResponse.
 *
 * The handler is async (it awaits json()), so the recorder cannot synchronously
 * know when every capture is settled. We therefore collect each capture's promise
 * in a pending list and have stop() await them all before detaching — that makes
 * `captured` deterministic for callers (and tests) the moment stop() resolves.
 */
/**
 * Longest stop() waits for response bodies still being read. A streaming or long-poll response
 * advertises JSON and never finishes, so an unbounded wait hangs a page that has long rendered.
 */
export const RECORDER_STOP_MS = 2_000;

export function recordApiTraffic(page: ResponseEmitter): NetworkRecorder {
  const captured: CapturedResponse[] = [];
  const pending: Promise<void>[] = [];

  const handler = (res: ResponseLike): void => {
    if (res.status() >= 400) return;
    const headers = res.headers();
    const contentType = headers["content-type"] ?? "";
    if (!isJsonContentType(contentType)) return;

    const p = (async () => {
      try {
        const body = await res.json();
        const req = res.request();
        let requestHeaders: Record<string, string> | undefined;
        let requestBody: string | undefined;
        try {
          requestHeaders = req.headers?.();
          requestBody = req.postData?.() ?? undefined;
        } catch {
          // A backend without these accessors: replay falls back to url + method.
        }
        captured.push({
          url: res.url(),
          method: res.request().method(),
          status: res.status(),
          contentType,
          resourceType: res.request().resourceType?.(),
          body,
          ...(requestHeaders ? { requestHeaders } : {}),
          ...(requestBody !== undefined ? { requestBody } : {}),
        });
      } catch {
        // Response advertised JSON but didn't parse — skip it.
      }
    })();
    pending.push(p);
  };

  page.on("response", handler);

  return {
    captured,
    async stop(): Promise<void> {
      page.off?.("response", handler);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cutoff = new Promise<void>((resolve) => { timer = setTimeout(resolve, RECORDER_STOP_MS); });
      await Promise.race([Promise.all(pending), cutoff]).finally(() => clearTimeout(timer));
    },
  };
}

/** A response is "primary" data traffic when it came from an XHR or fetch request. */
function isPrimaryTraffic(res: CapturedResponse): boolean {
  return res.resourceType === "xhr" || res.resourceType === "fetch";
}

/**
 * Pick the response whose JSON body contains `needle`. Prefer xhr/fetch traffic
 * over anything else (those are the real data APIs); among equally-ranked matches
 * prefer the longest serialized body. Returns null if nothing matches.
 */
export function findDataResponse(captured: CapturedResponse[], needle: string): CapturedResponse | null {
  let best: CapturedResponse | null = null;
  let bestPrimary = false;
  let bestLen = -1;

  for (const res of captured) {
    const serialized = JSON.stringify(res.body) ?? "";
    if (!serialized.includes(needle)) continue;

    const primary = isPrimaryTraffic(res);
    const len = serialized.length;

    // Primary traffic always beats non-primary; within the same tier, longest wins.
    if (best === null || (primary && !bestPrimary) || (primary === bestPrimary && len > bestLen)) {
      best = res;
      bestPrimary = primary;
      bestLen = len;
    }
  }
  return best;
}

// The one way the Collector calls the hosted server. Plain ES module, no build step.

/** Every failure carries a fixed `reason` for the metrics (extension-metrics.ts on the server lists them). */
export function failure(reason, message) {
  return Object.assign(new Error(message), { reason });
}

const BY_STATUS = {
  400: "bad_request", 401: "unauthorized", 403: "forbidden", 408: "timeout", 409: "conflict", 413: "too_large", 415: "bad_request",
  422: "not_signed_in", 429: "rate_limited",
};
const statusReason = status => BY_STATUS[status] ?? (status >= 500 ? "server_error" : "other");

/** Long enough for the server to open the site and check the login. */
export const TIMEOUT_MS = 120_000;
export const RETRY_MS = 2_000;

/**
 * POST JSON. Returns the reply, or throws with a `reason`: `explain(status, detail)`
 * words a refusal. With `retry`, one more try follows when the server was not
 * reached (no connection, or a proxy's own 502/503/504 page), as during a deploy.
 * Only ask for that when sending the same body twice is harmless.
 */
export async function postJson(url, { apiKey, body, explain, retry = false, fetchFn = fetch, timeoutMs = TIMEOUT_MS, retryMs = RETRY_MS }) {
  const version = globalThis.chrome?.runtime?.getManifest?.().version;
  for (let triesLeft = retry ? 1 : 0; ; triesLeft--) {
    let res;
    try {
      res = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, ...(version ? { "x-hypercrawl-extension": version } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err?.name === "TimeoutError") throw failure("timeout", `HyperCrawl did not answer within ${timeoutMs / 1000} seconds. Try again in a minute.`);
      if (triesLeft > 0) {
        await new Promise(resolve => setTimeout(resolve, retryMs));
        continue;
      }
      throw failure("network", `Could not reach HyperCrawl at ${new URL(url).host}. Check your connection and the server URL under Settings.`);
    }
    let reply = null;
    try {
      reply = await res.json();
    } catch {
      // A proxy error page is not JSON; the status below still says what happened.
    }
    if (res.ok) return reply ?? {};
    if (reply === null && triesLeft > 0 && [502, 503, 504].includes(res.status)) {
      await new Promise(resolve => setTimeout(resolve, retryMs));
      continue;
    }
    throw failure(statusReason(res.status), explain(res.status, (reply && reply.error) || res.statusText || "no reason given"));
  }
}

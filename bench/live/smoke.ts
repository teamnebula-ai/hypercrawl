/**
 * Suite live-smoke (opt-in, BENCH_LIVE=1 only; never in CI). The real-page corpus
 * benchmark is the `live` suite (bench/live/suite.ts); this one does real network. Fetches a small fixed
 * URL list with plain HTTP and runs the cheap rungs on it: block detection with
 * the real status, then the data waterfall + intent check. Reports success, the
 * tier reached, USD (always 0 for these rungs) and wall time. This is a smoke
 * check of real-world pages, not a statistically meaningful benchmark.
 */
import { detectBlock, runDataIntent } from "../adapters.js";
import { CAPTURE_UA } from "./corpus.js";
import type { SuiteResult } from "../lib/types.js";
import { errMsg, ratio } from "../lib/util.js";

const LIVE_URLS: Array<{ url: string; needle: string }> = [
  { url: "https://example.com/", needle: "" },
  { url: "https://www.iana.org/help/example-domains", needle: "" },
  { url: "https://developer.mozilla.org/en-US/docs/Web/HTML", needle: "" },
  { url: "https://en.wikipedia.org/wiki/Web_scraping", needle: "" },
  { url: "https://httpbin.org/status/403", needle: "" },
];

export async function runLiveSmoke(): Promise<SuiteResult> {
  if (process.env.BENCH_LIVE !== "1") {
    return { name: "live-smoke", skipped: true, skipReason: "set BENCH_LIVE=1 to run", metrics: {}, cases: [], durationMs: 0 };
  }
  const t0 = performance.now();
  const cases: SuiteResult["cases"] = [];
  let ok = 0, blocked = 0, dataSuccess = 0, wallMs = 0;
  for (const { url, needle } of LIVE_URLS) {
    const s = performance.now();
    try {
      const res = await fetch(url, {
        headers: { "user-agent": CAPTURE_UA },
        signal: AbortSignal.timeout(15_000),
      });
      const html = await res.text();
      const isBlocked = detectBlock(html, res.status);
      const data = await runDataIntent({ url, html, needle });
      const ms = Math.round(performance.now() - s);
      wallMs += ms;
      if (isBlocked) blocked++;
      else ok++;
      if (data.success) dataSuccess++;
      cases.push({ id: url, status: res.status, blocked: isBlocked, tier: isBlocked ? "direct:blocked" : `direct:${data.via}`, dataSuccess: data.success, usd: 0, wallMs: ms });
    } catch (e) {
      const ms = Math.round(performance.now() - s);
      wallMs += ms;
      cases.push({ id: url, error: errMsg(e), usd: 0, wallMs: ms });
    }
  }
  return {
    name: "live-smoke",
    metrics: {
      urls: LIVE_URLS.length,
      okRate: ratio(ok, LIVE_URLS.length),
      blocked,
      dataSuccess,
      usd: 0,
      meanWallMs: Math.round(wallMs / LIVE_URLS.length),
    },
    cases,
    durationMs: Math.round(performance.now() - t0),
  };
}

/**
 * Manual smoke (NOT CI): live native TikTok extraction via Path B — HyperCrawl's
 * own hardened browser through a residential/mobile proxy. TikTok's own JS signs
 * and fetches item_list; we capture it and map it. No signer, no KYC.
 *
 * Requires a residential/mobile proxy (e.g. IPRoyal) — set HYPERCRAWL_NATIVE_PROXY:
 *
 *   HYPERCRAWL_NATIVE_PROXY=http://user:pass@host:port \
 *     npx tsx scripts/tiktok-capture-smoke.ts <tiktok-username>
 *
 * Prints the engine, the record count, and a sample. A datacenter IP (no proxy)
 * will be blocked by TikTok and yield 0 — that is the whole reason for the proxy.
 */

import { withDrivablePage } from "@hypercrawl/core";
import { platformFetch, captureJsonAfterNavigate, type CaptureablePage } from "@hypercrawl/platforms";

const username = process.argv[2] ?? "tiktok";
// Same native-first fallback as the server: the documented native proxy, then the general one.
const proxy = process.env.HYPERCRAWL_NATIVE_PROXY || process.env.HYPERCRAWL_PROXY;
if (!proxy) {
  console.error("Set HYPERCRAWL_NATIVE_PROXY (or HYPERCRAWL_PROXY) to a residential/mobile proxy URL (e.g. IPRoyal).");
  process.exit(1);
}

// The puppeteer-extra-stealth backend is required for TikTok: the plain
// Playwright backend is detected and TikTok answers item_list with an empty body.
const { page, close } = await withDrivablePage({ proxy, backend: "puppeteer", headless: true });
try {
  const browserCapture = (navUrl: string, marker: string): Promise<unknown | null> =>
    captureJsonAfterNavigate(page as unknown as CaptureablePage, navUrl, marker, {
      tries: 24,
      intervalMs: 2000,
      // TikTok fires item_list only on scroll — nudge the page each poll.
      // (Puppeteer's mouse.wheel takes an object, unlike Playwright's.)
      nudge: async () => {
        await (page as unknown as { mouse: { wheel: (o: { deltaY: number }) => Promise<void> } }).mouse.wheel({ deltaY: 3000 });
      },
    });

  const res = await platformFetch(
    { capability: "posts", input: { platform: "tiktok", username } },
    { browserCapture },
  );

  const records = res?.records ?? [];
  console.log(
    JSON.stringify(
      {
        username,
        engine: res?.engine ?? null,
        count: records.length,
        sample: records[0]
          ? {
              id: records[0].id,
              url: records[0].url,
              desc: String(records[0].fields.desc ?? "").slice(0, 60),
              plays: (records[0].fields.stats as { playCount?: number } | undefined)?.playCount,
            }
          : null,
      },
      null,
      2,
    ),
  );
} finally {
  await close();
}

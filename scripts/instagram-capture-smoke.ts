/**
 * Manual smoke (NOT CI): live native Instagram extraction via Path B — our own
 * hardened browser through a residential proxy. IG ships the profile JSON in the
 * rendered document, so we parse that (primary) and fall back to intercepting the
 * web_profile_info XHR. No signer, no KYC, no login for public profiles.
 *
 * Requires a residential proxy (e.g. IPRoyal) — set HYPERCRAWL_NATIVE_PROXY:
 *
 *   HYPERCRAWL_NATIVE_PROXY=http://user:pass@host:port \
 *     npx tsx scripts/instagram-capture-smoke.ts <instagram-username>
 *
 * Prints the engine, the record count, and a sample. A datacenter IP will be
 * blocked/login-walled by IG and yield 0 — that is the whole reason for the proxy.
 */

import { withDrivablePage } from "@hypercrawl/core";
import { platformFetch, captureJsonAfterNavigate, type CaptureablePage } from "@hypercrawl/platforms";

const username = process.argv[2] ?? "instagram";
const proxy = process.env.HYPERCRAWL_NATIVE_PROXY ?? process.env.HYPERCRAWL_PROXY;
if (!proxy) {
  console.error("Set HYPERCRAWL_NATIVE_PROXY (or HYPERCRAWL_PROXY) to a residential proxy URL (e.g. IPRoyal).");
  process.exit(1);
}

const { page, close } = await withDrivablePage({ proxy, backend: "puppeteer", headless: true });
try {
  const p = page as unknown as {
    goto: (u: string, o?: { waitUntil?: string; timeout?: number }) => Promise<unknown>;
    content: () => Promise<string>;
    mouse: { wheel: (o: { deltaY: number }) => Promise<void> };
  };

  // Primary: rendered HTML -> embedded profile JSON.
  const browserRenderHtml = async (navUrl: string): Promise<string | null> => {
    await p.goto(navUrl, { waitUntil: "domcontentloaded", timeout: 90_000 }).catch(() => {});
    const html = await p.content().catch(() => null);
    return typeof html === "string" && html.length > 0 ? html : null;
  };

  // Fallback: intercept the web_profile_info XHR (fires on scroll for some IPs).
  const browserCapture = (navUrl: string, marker: string): Promise<unknown | null> =>
    captureJsonAfterNavigate(page as unknown as CaptureablePage, navUrl, marker, {
      tries: 24,
      intervalMs: 2000,
      nudge: async () => {
        await p.mouse.wheel({ deltaY: 3000 });
      },
    });

  const res = await platformFetch(
    { capability: "posts", input: { platform: "instagram", username } },
    { browserRenderHtml, browserCapture },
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
              caption: String(records[0].fields.caption ?? "").slice(0, 60),
              likeCount: records[0].fields.likeCount,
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

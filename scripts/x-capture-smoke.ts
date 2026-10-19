/**
 * Manual smoke (NOT CI): live native X/Twitter extraction via Path B — our own
 * hardened browser through a residential proxy. X's JS runs its GraphQL; we
 * intercept the UserTweets XHR and tree-walk it into records. No signer, no KYC.
 *
 * Requires a residential proxy (e.g. IPRoyal) — set HYPERCRAWL_NATIVE_PROXY:
 *
 *   HYPERCRAWL_NATIVE_PROXY=http://user:pass@host:port \
 *     npx tsx scripts/x-capture-smoke.ts <handle>
 *
 * Prints the engine, the record count, and a sample. Note: X increasingly
 * login-walls guest timelines; a 0 here may mean the account pool (logged-in
 * session) is required rather than a proxy problem.
 */

import { withDrivablePage } from "@hypercrawl/core";
import { platformFetch, captureJsonAfterNavigate, type CaptureablePage } from "@hypercrawl/platforms";

const handle = process.argv[2] ?? "x";
const proxy = process.env.HYPERCRAWL_NATIVE_PROXY ?? process.env.HYPERCRAWL_PROXY;
if (!proxy) {
  console.error("Set HYPERCRAWL_NATIVE_PROXY (or HYPERCRAWL_PROXY) to a residential proxy URL (e.g. IPRoyal).");
  process.exit(1);
}

const { page, close } = await withDrivablePage({ proxy, backend: "puppeteer", headless: true });
try {
  const browserCapture = (navUrl: string, marker: string): Promise<unknown | null> =>
    captureJsonAfterNavigate(page as unknown as CaptureablePage, navUrl, marker, {
      tries: 24,
      intervalMs: 2000,
      // X streams the timeline on scroll — nudge each poll.
      nudge: async () => {
        await (page as unknown as { mouse: { wheel: (o: { deltaY: number }) => Promise<void> } }).mouse.wheel({ deltaY: 3000 });
      },
    });

  const res = await platformFetch(
    { capability: "posts", input: { platform: "x", handle } },
    { browserCapture },
  );

  const records = res?.records ?? [];
  console.log(
    JSON.stringify(
      {
        handle,
        engine: res?.engine ?? null,
        count: records.length,
        sample: records[0]
          ? {
              id: records[0].id,
              url: records[0].url,
              text: String(records[0].fields.text ?? "").slice(0, 60),
              favoriteCount: records[0].fields.favoriteCount,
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

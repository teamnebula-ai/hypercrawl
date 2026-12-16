/** CI gate: every save and scrape works from the real popup, and the metrics agree with what happened. */
import { expect, it, vi } from "vitest";
import { runExtensionFlows } from "./flows.js";

it("saves and scrapes from the real extension without an error, and counts every attempt", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { flows, messages, metrics } = await runExtensionFlows({ iterations: 2 });
  for (const [name, flow] of Object.entries(flows)) {
    expect(flow, name).toMatchObject({ failed: 0, errors: [] });
    // Far above a normal run (well under a second): this catches a hang, not a slow machine.
    expect(flow.p95Ms, name).toBeLessThan(10_000);
  }
  expect(messages).toEqual({
    "login refused by the site": "Verify failed: the site showed a sign-in page",
    "extension not allowed": "Upload error: HyperCrawl answered 403: origin not allowed",
    "wrong API key": "Wrong account or API key: invalid API key",
  });
  const runs = Object.values(flows).reduce((n, f) => n + f.runs, 0);
  expect(metrics.attempts).toMatchObject({
    total: runs + 3, failed: 3, reasons: { not_signed_in: 1, forbidden: 1, unauthorized: 1 }, failingSites: { "shop.example.test": 3 },
  });
  // The server saw the refused and the retried save too; the wrong key belongs to no tenant.
  expect(metrics.requests).toMatchObject({ total: runs + 3, reasons: { not_signed_in: 1, forbidden: 1, server_error: 1 } });
}, 120_000);

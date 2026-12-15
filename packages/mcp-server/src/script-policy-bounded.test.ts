/**
 * The in-memory action history stays bounded: a successful claim is kept only while it
 * can still count toward the rolling 24-hour window (or be released), so a long-running
 * server's memory does not grow with every action it ever took.
 */
import { describe, expect, it } from "vitest";
import type { ActionPolicyContext, ClaimRequest } from "@hypercrawl/scripts";
import { InMemoryActionHistory, scriptActionPolicy } from "./script-policy.js";

const HOUR = 60 * 60 * 1000;
const sizes = (h: InMemoryActionHistory) => {
  const inner = h as unknown as { claims: Map<string, number>; times: Map<string, number[]> };
  return { claims: inner.claims.size, times: inner.times.size };
};

describe("InMemoryActionHistory memory", () => {
  it("successful claims older than the window are dropped, across tenants, scripts and keys", async () => {
    let now = 0;
    const history = new InMemoryActionHistory();
    const policy = scriptActionPolicy({ env: { HYPERCRAWL_SCRIPT_MIN_GAP_S: "0" }, history, now: () => now });
    for (let i = 0; i < 500; i++) {
      now += HOUR;
      const scope = `tenant-${i % 7}`;
      const scriptId = `script-${i}`;
      const ctx: ActionPolicyContext = { scriptId, scriptVersion: 1, intent: "post", scope, stepId: "post", host: "a.test", url: "https://a.test/" };
      const req: ClaimRequest = { scope, key: `key-${i}`, scriptId, scriptVersion: 1 };
      const admitted = await policy.admit!(ctx, req, async () => ({ claimed: true }));
      expect(admitted.allow).toBe(true);
    }
    // One action an hour: at most the last 24 hours' worth (plus the boundary) are kept.
    expect(sizes(history).claims).toBeLessThanOrEqual(25);
    expect(sizes(history).times).toBeLessThanOrEqual(25);
  });

  it("a claim inside the window can still be released, giving its cap slot back", async () => {
    let now = 0;
    const history = new InMemoryActionHistory();
    const policy = scriptActionPolicy({ env: { HYPERCRAWL_SCRIPT_DAILY_CAP: "1", HYPERCRAWL_SCRIPT_MIN_GAP_S: "0" }, history, now: () => now });
    const ctx: ActionPolicyContext = { scriptId: "x.post", scriptVersion: 1, intent: "post", scope: "t", stepId: "post", host: "a.test", url: "https://a.test/" };
    const req = (key: string): ClaimRequest => ({ scope: "t", key, scriptId: "x.post", scriptVersion: 1 });
    expect((await policy.admit!(ctx, req("a"), async () => ({ claimed: true }))).allow).toBe(true);
    now += HOUR;
    expect((await policy.admit!(ctx, req("b"), async () => ({ claimed: true }))).allow).toBe(false);
    await policy.release!(req("a"));
    expect((await policy.admit!(ctx, req("b"), async () => ({ claimed: true }))).allow).toBe(true);
    // Old enough to leave the window: dropped, so nothing is left to release or count.
    now += 25 * HOUR;
    expect((await policy.admit!(ctx, req("c"), async () => ({ claimed: true }))).allow).toBe(true);
    expect(sizes(history).claims).toBe(1);
  });
});

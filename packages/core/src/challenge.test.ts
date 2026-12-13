import { describe, it, expect, vi } from "vitest";
import { waitForChallengeResolved, type ChallengePage } from "./browser.js";

/** Fake page whose content() walks a scripted sequence of HTML snapshots. */
function fakePage(sequence: string[]): ChallengePage & { waits: number } {
  let i = 0;
  const p = {
    waits: 0,
    content: vi.fn(async () => sequence[Math.min(i, sequence.length - 1)]!),
    waitForTimeout: vi.fn(async (_ms: number) => {
      i++;
      p.waits++;
    }),
  };
  return p as unknown as ChallengePage & { waits: number };
}

describe("waitForChallengeResolved", () => {
  const realPage = "<html><body><h1>Real</h1><script type=\"application/ld+json\">{}</script></body></html>";
  const wafStub =
    '<html><head><title></title><script>window.gokuProps={"key":"x"}</script></head><body></body></html>';

  it("returns immediately when the first snapshot is not a challenge", async () => {
    const page = fakePage([realPage]);
    const r = await waitForChallengeResolved(page, { now: makeClock() });
    expect(r.solved).toBe(true);
    expect(page.waits).toBe(0);
    expect(page.waitForTimeout).not.toHaveBeenCalled();
  });

  it("waits through a redirect before reading the destination page", async () => {
    const page = fakePage([realPage]);
    vi.mocked(page.content)
      .mockRejectedValueOnce(new Error("page.content: Unable to retrieve content because the page is navigating and changing the content."));

    const result = await waitForChallengeResolved(page);

    expect(result).toEqual({ solved: true, html: realPage });
    expect(page.waitForTimeout).toHaveBeenCalledWith(100);
  });

  it("propagates content errors unrelated to navigation", async () => {
    const page = fakePage([realPage]);
    vi.mocked(page.content).mockRejectedValueOnce(new Error("page closed"));

    await expect(waitForChallengeResolved(page)).rejects.toThrow("page closed");
    expect(page.waitForTimeout).not.toHaveBeenCalled();
  });

  it("polls until an AWS WAF challenge resolves to real content", async () => {
    // stub, stub, then the real page after the challenge solves + reloads
    const page = fakePage([wafStub, wafStub, realPage]);
    const r = await waitForChallengeResolved(page, { intervalMs: 100, timeoutMs: 10000, now: makeClock() });
    expect(r.solved).toBe(true);
    expect(r.html).toContain("Real");
    expect(page.waits).toBeGreaterThanOrEqual(2);
  });

  it("gives up (solved:false) when the challenge never resolves within the budget", async () => {
    const page = fakePage([wafStub, wafStub, wafStub, wafStub, wafStub]);
    const r = await waitForChallengeResolved(page, { intervalMs: 1000, timeoutMs: 2500, now: makeClock() });
    expect(r.solved).toBe(false);
  });

  it("can be disabled (enabled:false) — no wait, returns current content", async () => {
    const page = fakePage([wafStub]);
    const r = await waitForChallengeResolved(page, { enabled: false, now: makeClock() });
    expect(r.solved).toBe(false);
    expect(page.waitForTimeout).not.toHaveBeenCalled();
  });
});

/** Deterministic monotonic clock advancing 1000ms per call. */
function makeClock(): () => number {
  let t = 0;
  return () => (t += 1000);
}

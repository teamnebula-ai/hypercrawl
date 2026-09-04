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

  it("retries page content while a single-page app is navigating", async () => {
    let reads = 0;
    const page: ChallengePage = {
      content: vi.fn(async () => {
        reads++;
        if (reads === 1) {
          throw new Error(
            "page.content: Unable to retrieve content because the page is navigating and changing the content.",
          );
        }
        return realPage;
      }),
      waitForTimeout: vi.fn(async () => {}),
    };

    const result = await waitForChallengeResolved(page, {
      intervalMs: 10,
      timeoutMs: 5000,
      now: makeClock(),
    });

    expect(result.solved).toBe(true);
    expect(reads).toBe(2);
    expect(page.waitForTimeout).toHaveBeenCalledWith(10);
  });

  it("does not hide a permanent page content failure", async () => {
    const page: ChallengePage = {
      content: vi.fn(async () => {
        throw new Error("browser process exited");
      }),
      waitForTimeout: vi.fn(async () => {}),
    };

    await expect(waitForChallengeResolved(page)).rejects.toThrow(
      "browser process exited",
    );
    expect(page.waitForTimeout).not.toHaveBeenCalled();
  });
});

/** Deterministic monotonic clock advancing 1000ms per call. */
function makeClock(): () => number {
  let t = 0;
  return () => (t += 1000);
}

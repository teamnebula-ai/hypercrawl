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

const realPageHtml = "<html><body><h1>Real</h1><script type=\"application/ld+json\">{}</script></body></html>";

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

  describe("fail fast on a block that waiting cannot clear", () => {
    const denied =
      "<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1>You don't have permission to access this server." +
      "<p>Reference #18.ccd50b17.1700000000.1a2b3c4</p></body></html>";
    const cloudflare =
      '<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={cvId:"3"}</script></body></html>';

    it("stops a static block that stays unchanged for the static window, long before the challenge budget", async () => {
      const page = fakePage(Array(50).fill(denied));
      const r = await waitForChallengeResolved(page, { intervalMs: 1000, timeoutMs: 20_000, staticTimeoutMs: 3000, now: makeClock() });
      expect(r.solved).toBe(false);
      expect(page.waits).toBeLessThanOrEqual(4);
    });

    it("keeps waiting while a static-looking page is still changing, then returns the real page", async () => {
      const shell = (n: number) => `<html><head><title></title></head><body><div id='root'>loading ${n}</div></body></html>`;
      const page = fakePage([shell(0), shell(1), shell(2), shell(3), shell(4), shell(5), realPageHtml]);
      const r = await waitForChallengeResolved(page, { intervalMs: 1000, timeoutMs: 20_000, staticTimeoutMs: 3000, now: makeClock() });
      expect(r.solved).toBe(true);
      expect(r.html).toContain("Real");
    });

    it("gives a self-solving challenge its whole budget even when the snapshots are identical", async () => {
      const page = fakePage(Array(50).fill(cloudflare));
      const r = await waitForChallengeResolved(page, { intervalMs: 1000, timeoutMs: 6000, staticTimeoutMs: 2000, now: makeClock() });
      expect(r.solved).toBe(false);
      expect(page.waits).toBeGreaterThanOrEqual(5);
    });

    it("uses the default settings when no timeout is passed: a self-solving challenge ends by 8s, not 20s", async () => {
      const page = fakePage(Array(50).fill(cloudflare));
      let t = 0;
      const clock = () => t;
      vi.mocked(page.waitForTimeout).mockImplementation(async (ms: number) => { t += ms; });
      const r = await waitForChallengeResolved(page, { now: clock });
      expect(r.solved).toBe(false);
      expect(t).toBeLessThanOrEqual(9_500);
    });

    it("a static block ends by the default 3s window, not 20s", async () => {
      const page = fakePage(Array(50).fill(denied));
      let t = 0;
      vi.mocked(page.waitForTimeout).mockImplementation(async (ms: number) => { t += ms; });
      const r = await waitForChallengeResolved(page, { now: () => t });
      expect(r.solved).toBe(false);
      expect(t).toBeLessThanOrEqual(4_500);
    });
  });
});

describe("waitForChallengeResolved with a network-idle signal (S3: condition waits, not fixed sleeps)", () => {
  const denied =
    "<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1>You don't have permission to access this server." +
    "<p>Reference #18.ccd50b17.1700000000.1a2b3c4</p></body></html>";
  const thin = "<html><head><title>Fixture</title></head><body><a href='/compose'>Compose</a></body></html>";
  const cloudflare =
    '<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={cvId:"3"}</script></body></html>';

  it.each([["a denial page", denied], ["a thin stub", thin]])(
    "gives up on %s that stopped changing as soon as the network is idle, not after the 3 s static window", async (_name, html) => {
      const page = fakePage(Array(50).fill(html));
      let t = 0;
      vi.mocked(page.waitForTimeout).mockImplementation(async (ms: number) => { t += ms; });
      const networkIdle = vi.fn(async (_ms: number) => true);
      const r = await waitForChallengeResolved(page, { now: () => t, networkIdle });
      expect(r).toEqual({ solved: false, html });
      expect(networkIdle).toHaveBeenCalledTimes(1);
      expect(t).toBeLessThan(1000);
    },
  );

  it("keeps polling a static-looking page that is still changing, even on an idle network, and returns the real page", async () => {
    const shell = (n: number) => `<html><head><title></title></head><body><div id='root'>loading ${n}</div></body></html>`;
    const page = fakePage([shell(0), shell(1), shell(2), shell(3), realPageHtml]);
    const networkIdle = vi.fn(async (_ms: number) => true);
    const r = await waitForChallengeResolved(page, { now: makeClock(), timeoutMs: 20_000, networkIdle });
    expect(r.solved).toBe(true);
    expect(r.html).toContain("Real");
  });

  it("a network that never goes idle keeps the static window as before", async () => {
    const page = fakePage(Array(50).fill(denied));
    let t = 0;
    vi.mocked(page.waitForTimeout).mockImplementation(async (ms: number) => { t += ms; });
    const networkIdle = vi.fn(async (ms: number) => { t += ms; return false; });
    const r = await waitForChallengeResolved(page, { now: () => t, networkIdle });
    expect(r.solved).toBe(false);
    expect(networkIdle).toHaveBeenCalled();
    expect(t).toBeGreaterThanOrEqual(3000);
  });

  it("never shortens a self-solving challenge: the network-idle signal is not consulted", async () => {
    const page = fakePage(Array(50).fill(cloudflare));
    let t = 0;
    vi.mocked(page.waitForTimeout).mockImplementation(async (ms: number) => { t += ms; });
    const networkIdle = vi.fn(async (_ms: number) => true);
    const r = await waitForChallengeResolved(page, { now: () => t, networkIdle });
    expect(r.solved).toBe(false);
    expect(networkIdle).not.toHaveBeenCalled();
    expect(t).toBeGreaterThanOrEqual(8000);
  });
});

/** Deterministic monotonic clock advancing 1000ms per call. */
function makeClock(): () => number {
  let t = 0;
  return () => (t += 1000);
}

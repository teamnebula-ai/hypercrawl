import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ResponseLike } from "./network.js";
import { recordApiTraffic } from "./network.js";
import { makeLearnApi, makeSinglePassLearn, type RecordingHandle } from "./learn-browser.js";

/**
 * Learn-mode parity for the Puppeteer backend. Two things are proven WITHOUT a real
 * browser (the real openers launch one and are covered by gated smoke):
 *
 * 1. Routing — `openRecordingSession(opts)` resolves the SAME backend precedence as the
 *    rest of the engine (explicit opt -> HYPERCRAWL_BACKEND -> "playwright") and dispatches
 *    to the Playwright vs Puppeteer recording opener accordingly. We assert dispatch at the
 *    shared seam BOTH openers funnel through (`withDrivablePage`): the routing flows the
 *    resolved backend into it, and the puppeteer opener forces `backend: "puppeteer"`.
 * 2. Contract compatibility — a Puppeteer-shaped `RecordingHandle` (network recorder over a
 *    `ResponseLike` stream, `settle` via a plain timer since Puppeteer has no
 *    `page.waitForTimeout`) distills correctly through the unchanged `makeLearnApi` /
 *    `makeSinglePassLearn` orchestration. This is the behavior `openPuppeteerRecordingSession`
 *    hands back, exercised here over the same fakes the network recorder is built for.
 */

// Mock the shared browser seam BOTH recording openers funnel through. This lets the routing
// test assert which backend each path resolves WITHOUT launching a browser, and exercises the
// real `openRecordingSession` / `openPuppeteerRecordingSession` dispatch (not a re-stub).
const withDrivablePageMock = vi.fn(async (_opts?: { backend?: string }) => ({
  page: {
    on: () => undefined,
    content: async () => "<html></html>",
    goto: async () => undefined,
  } as unknown,
  close: async () => undefined,
}));

vi.mock("./browser.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./browser.js")>();
  return { ...actual, withDrivablePage: (opts?: unknown) => withDrivablePageMock(opts as { backend?: string }) };
});

describe("openRecordingSession — backend routing", () => {
  beforeEach(() => {
    withDrivablePageMock.mockClear();
    delete process.env.HYPERCRAWL_BACKEND;
  });
  afterEach(() => {
    delete process.env.HYPERCRAWL_BACKEND;
  });

  it("defaults to the Playwright recording session when no backend is given", async () => {
    const { openRecordingSession } = await import("./learn-browser.js");
    await openRecordingSession();
    // The Playwright path opens the drivable page WITHOUT forcing a backend (default resolves
    // to playwright downstream), so the opts it threads carry no `backend: "puppeteer"`.
    expect(withDrivablePageMock).toHaveBeenCalledTimes(1);
    expect(withDrivablePageMock.mock.calls[0]![0]?.backend).not.toBe("puppeteer");
  });

  it("routes to the Puppeteer recording session when backend: 'puppeteer'", async () => {
    const { openRecordingSession } = await import("./learn-browser.js");
    await openRecordingSession({ backend: "puppeteer" });
    // The Puppeteer path forces backend: "puppeteer" into withDrivablePage.
    expect(withDrivablePageMock).toHaveBeenCalledTimes(1);
    expect(withDrivablePageMock.mock.calls[0]![0]?.backend).toBe("puppeteer");
  });

  it("honors HYPERCRAWL_BACKEND=puppeteer when no explicit backend is given", async () => {
    process.env.HYPERCRAWL_BACKEND = "puppeteer";
    const { openRecordingSession } = await import("./learn-browser.js");
    await openRecordingSession();
    expect(withDrivablePageMock).toHaveBeenCalledTimes(1);
    expect(withDrivablePageMock.mock.calls[0]![0]?.backend).toBe("puppeteer");
  });
});

/** Build a synthetic ResponseLike (same shape as Puppeteer's HTTPResponse exposes). */
function fakeResponse(opts: { url: string; method?: string; resourceType?: string; body: unknown }): ResponseLike {
  return {
    url: () => opts.url,
    status: () => 200,
    request: () => ({ method: () => opts.method ?? "GET", resourceType: () => opts.resourceType ?? "fetch" }),
    headers: () => ({ "content-type": "application/json" }),
    json: async () => opts.body,
  };
}

/** A minimal response emitter standing in for the Puppeteer page's "response" stream. */
class FakeResponseStream {
  private handlers = new Set<(res: ResponseLike) => void>();
  on(_event: "response", handler: (res: ResponseLike) => void): void {
    this.handlers.add(handler);
  }
  off(_event: "response", handler: (res: ResponseLike) => void): void {
    this.handlers.delete(handler);
  }
  emit(res: ResponseLike): void {
    for (const h of this.handlers) h(res);
  }
}

/**
 * Build a Puppeteer-SHAPED RecordingHandle: a real `recordApiTraffic` recorder over a fake
 * response stream, navigation that emits the data response, and `settle` as a plain timer
 * (NOT page.waitForTimeout — Puppeteer removed it). This is exactly the handle
 * `openPuppeteerRecordingSession` returns, minus the live browser; it lets us prove the
 * unchanged learn orchestration distills a Puppeteer recording the same as a Playwright one.
 */
function puppeteerShapedHandle(emitOnNavigate: ResponseLike[], html = "<html>render</html>"): RecordingHandle & {
  closed: boolean;
  settled: boolean;
} {
  const stream = new FakeResponseStream();
  const recorder = recordApiTraffic(stream);
  const state = { closed: false, settled: false };
  return {
    recorder,
    navigate: async () => {
      for (const res of emitOnNavigate) stream.emit(res);
    },
    settle: async (_ms: number) => {
      // Plain-timer settle (0ms here) — the Puppeteer path can't use page.waitForTimeout.
      await new Promise((r) => setTimeout(r, 0));
      state.settled = true;
    },
    content: async () => html,
    close: async () => {
      state.closed = true;
    },
    get closed() {
      return state.closed;
    },
    get settled() {
      return state.settled;
    },
  } as unknown as RecordingHandle & { closed: boolean; settled: boolean };
}

describe("Puppeteer-shaped recording handle distills through the unchanged learn orchestration", () => {
  const dataResponse = fakeResponse({
    url: "https://api.x.com/items?q=1",
    method: "GET",
    resourceType: "fetch",
    body: { items: ["WIDGET-42"] },
  });

  it("makeLearnApi navigates, settles via a plain timer, stops, and distills the data API", async () => {
    const h = puppeteerShapedHandle([dataResponse]);
    const learn = makeLearnApi(async () => h, { settleMs: 0 });

    const req = await learn("https://x.com/items", "WIDGET-42");

    expect(req).toEqual({ url: "https://api.x.com/items?q=1", method: "GET", headers: {} });
    expect(h.settled).toBe(true);
    expect(h.closed).toBe(true);
  });

  it("makeSinglePassLearn records the data API during the HTML pass and reuses it without reopening", async () => {
    const h = puppeteerShapedHandle([dataResponse], "<html>rendered</html>");
    const open = vi.fn(async () => h);
    const pass = makeSinglePassLearn(open, { settleMs: 0 });

    const html = await pass.fetchHtml("https://x.com/items");
    expect(html).toBe("<html>rendered</html>");
    expect(open).toHaveBeenCalledTimes(1);
    expect(h.closed).toBe(true);

    const req = await pass.learnApi("https://x.com/items", "WIDGET-42");
    expect(req).toEqual({ url: "https://api.x.com/items?q=1", method: "GET", headers: {} });
    expect(open).toHaveBeenCalledTimes(1); // no second pass
  });

  it("yields null (and still closes) when the recorded traffic does not carry the needle", async () => {
    const h = puppeteerShapedHandle([dataResponse]);
    const learn = makeLearnApi(async () => h, { settleMs: 0 });

    const req = await learn("https://x.com/items", "NOPE");

    expect(req).toBeNull();
    expect(h.closed).toBe(true);
  });
});

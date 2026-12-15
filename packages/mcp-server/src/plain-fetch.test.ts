import { describe, expect, it, vi } from "vitest";
import { makePlainFetch } from "./plain-fetch.js";

const html = (body: string, init: ResponseInit = {}): Response =>
  new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, ...init });

describe("makePlainFetch", () => {
  it("returns html, status, content type and final url", async () => {
    const fetchImpl = vi.fn(async () => {
      const r = html("<h1>Hi</h1>");
      Object.defineProperty(r, "url", { value: "https://example.com/final" });
      return r;
    });
    const plain = makePlainFetch({ fetchImpl });
    expect(await plain("https://example.com/a")).toEqual({
      html: "<h1>Hi</h1>",
      status: 200,
      contentType: "text/html; charset=utf-8",
      url: "https://example.com/final",
    });
  });

  it("waits on the per-host throttle before sending, and only then", async () => {
    const order: string[] = [];
    const throttle = { wait: vi.fn(async (u: string) => void order.push(`wait:${u}`)) };
    const fetchImpl = vi.fn(async () => (order.push("fetch"), html("x")));
    await makePlainFetch({ fetchImpl, throttle })("https://example.com/a");
    expect(order).toEqual(["wait:https://example.com/a", "fetch"]);
  });

  it("sends the browser user agent and an HTML accept header, and follows redirects", async () => {
    const fetchImpl = vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => html("x"));
    await makePlainFetch({ fetchImpl, userAgent: "UA/1" })("https://example.com/a");
    const init = fetchImpl.mock.calls[0]![1]!;
    const headers = new Headers(init.headers);
    expect(headers.get("user-agent")).toBe("UA/1");
    expect(headers.get("accept")).toMatch(/text\/html/);
    expect(init.redirect).toBe("follow");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("hands the request to the egress-checked fetch, so a refusal propagates", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("egress denied: private address");
    });
    await expect(makePlainFetch({ fetchImpl })("http://10.0.0.1/")).rejects.toThrow(/egress denied/);
  });

  it("aborts at the page deadline instead of outliving it", async () => {
    const fetchImpl = vi.fn((_u: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => init!.signal!.addEventListener("abort", () => rej(new Error("aborted")))));
    const started = Date.now();
    await expect(makePlainFetch({ fetchImpl, timeoutMs: 5_000 })("https://example.com/", { deadlineAt: Date.now() + 40 })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("refuses a body past the size cap", async () => {
    const plain = makePlainFetch({ fetchImpl: async () => html("a".repeat(2_000)), maxBytes: 1_000 });
    await expect(plain("https://example.com/a")).rejects.toThrow(/size/i);
  });

  it("decodes the declared charset", async () => {
    const bytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9]); // "café" in latin1
    const fetchImpl = async () => new Response(bytes, { status: 200, headers: { "content-type": "text/html; charset=iso-8859-1" } });
    expect((await makePlainFetch({ fetchImpl })("https://example.com/a")).html).toBe("café");
  });

  it("reports an error status instead of throwing, so the caller can judge it", async () => {
    const plain = makePlainFetch({ fetchImpl: async () => html("denied", { status: 403 }) });
    expect(await plain("https://example.com/a")).toMatchObject({ status: 403, html: "denied" });
  });
});

describe("makePlainFetch same-URL reuse", () => {
  it("serves a second GET of one URL within the window from memory: no second request, no second throttle slot", async () => {
    const throttle = { wait: vi.fn(async () => {}) };
    const fetchImpl = vi.fn(async () => html("<h1>Hi</h1>"));
    let t = 1_000;
    const plain = makePlainFetch({ fetchImpl, throttle, reuseMs: 30_000, now: () => t });
    const a = await plain("https://example.com/a");
    t += 5_000;
    const b = await plain("https://example.com/a");
    expect(b).toEqual(a);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(throttle.wait).toHaveBeenCalledTimes(1);
  });

  it("fetches again after the window, for another URL, and when reuse is off", async () => {
    const fetchImpl = vi.fn(async () => html("x"));
    let t = 0;
    const plain = makePlainFetch({ fetchImpl, reuseMs: 1_000, now: () => t });
    await plain("https://example.com/a");
    await plain("https://example.com/b");
    t += 1_001;
    await plain("https://example.com/a");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const off = makePlainFetch({ fetchImpl, reuseMs: 0 });
    await off("https://example.com/a");
    await off("https://example.com/a");
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it("concurrent GETs of one URL share one request", async () => {
    let release!: () => void;
    const fetchImpl = vi.fn(() => new Promise<Response>((r) => (release = () => r(html("x")))));
    const plain = makePlainFetch({ fetchImpl, reuseMs: 30_000 });
    const p = Promise.all([plain("https://example.com/a"), plain("https://example.com/a")]);
    await Promise.resolve();
    release();
    await p;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not remember a failed request", async () => {
    const fetchImpl = vi.fn().mockRejectedValueOnce(new Error("reset")).mockResolvedValue(html("x"));
    const plain = makePlainFetch({ fetchImpl, reuseMs: 30_000 });
    await expect(plain("https://example.com/a")).rejects.toThrow();
    await expect(plain("https://example.com/a")).resolves.toMatchObject({ html: "x" });
  });
});

describe("makePlainFetch reuse and the throttle", () => {
  it("counts the reuse window from when the page arrived, not from when it queued for the throttle", async () => {
    let t = 0;
    // A robots Crawl-delay held this request 25 s in the throttle before it went out.
    const throttle = { wait: vi.fn(async () => void (t += 25_000)) };
    const fetchImpl = vi.fn(async () => html("<h1>Hi</h1>"));
    const plain = makePlainFetch({ fetchImpl, throttle, reuseMs: 30_000, now: () => t });
    await plain("https://example.com/a");
    t += 10_000; // 10 s after the page arrived, 35 s after the call
    await plain("https://example.com/a");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(throttle.wait).toHaveBeenCalledTimes(1);
  });

  it("offers the throttle's same-URL grace: its GET and the render that follows are one visit", async () => {
    const throttle = { wait: vi.fn(async (_url: string, _o?: { grantsGrace?: boolean }) => {}) };
    const plain = makePlainFetch({ fetchImpl: vi.fn(async () => html("<h1>Hi</h1>")), throttle });
    await plain("https://example.com/a");
    expect(throttle.wait).toHaveBeenCalledWith("https://example.com/a", { grantsGrace: true });
  });

  it("crawl then data on one URL under a 30 s Crawl-delay: one request, and the render that follows does not wait", async () => {
    const { crawlThrottleFromEnv } = await import("@hypercrawl/core");
    let t = 0;
    const slept: number[] = [];
    const throttle = crawlThrottleFromEnv(
      { HYPERCRAWL_CRAWL_JITTER_MS: "0" },
      { now: () => t, sleep: async (ms) => void (slept.push(ms), (t += ms)) },
      250,
      async () => 30_000,
    )!;
    const fetchImpl = vi.fn(async () => html("<table><tr><td>story</td></tr></table>"));
    const plain = makePlainFetch({ fetchImpl, throttle, reuseMs: 30_000, now: () => t });
    await plain("https://news.example.com/newest"); // hypercrawl_crawl
    await new Promise((r) => setTimeout(r, 0)); // robots lookup lands
    t += 300;
    await plain("https://news.example.com/newest"); // hypercrawl_acquire: reused page
    await throttle.wait("https://news.example.com/newest"); // acquire renders the same URL
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(slept).toEqual([]);
  });
});

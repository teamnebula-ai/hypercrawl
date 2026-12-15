import { describe, it, expect, vi } from "vitest";
import {
  recordApiTraffic,
  RECORDER_STOP_MS,
  findDataResponse,
  type ResponseLike,
  type CapturedResponse,
} from "./network.js";

/** Build a synthetic ResponseLike. `body` is returned by json(); `throws` makes json() reject. */
function fakeResponse(opts: {
  url: string;
  status?: number;
  method?: string;
  resourceType?: string;
  contentType?: string;
  body?: unknown;
  throws?: boolean;
}): ResponseLike {
  return {
    url: () => opts.url,
    status: () => opts.status ?? 200,
    request: () => ({ method: () => opts.method ?? "GET", resourceType: () => opts.resourceType ?? "xhr" }),
    headers: () => ({ "content-type": opts.contentType ?? "application/json; charset=utf-8" }),
    json: async () => {
      if (opts.throws) throw new Error("not json");
      return opts.body ?? {};
    },
  };
}

/** A minimal ResponseEmitter that lets a test emit synthetic responses on demand. */
class FakePage {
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
  get listenerCount(): number {
    return this.handlers.size;
  }
}

describe("recordApiTraffic", () => {
  it("captures only json/graphql responses with status < 400", async () => {
    const page = new FakePage();
    const rec = recordApiTraffic(page);

    page.emit(fakeResponse({ url: "https://x.com/api/items", body: { items: [1, 2, 3] } }));
    page.emit(
      fakeResponse({
        url: "https://x.com/graphql",
        contentType: "application/graphql-response+json",
        body: { data: { ok: true } },
      }),
    );
    // html document — must be ignored
    page.emit(fakeResponse({ url: "https://x.com/", contentType: "text/html", resourceType: "document", body: {} }));
    // 500 error — must be ignored even though it's json
    page.emit(fakeResponse({ url: "https://x.com/api/fail", status: 500, body: { error: "boom" } }));

    await rec.stop();

    expect(rec.captured).toHaveLength(2);
    expect(rec.captured.map((c) => c.url)).toEqual(["https://x.com/api/items", "https://x.com/graphql"]);
    expect(page.listenerCount).toBe(0);
  });

  it("guards against a json() that rejects", async () => {
    const page = new FakePage();
    const rec = recordApiTraffic(page);

    page.emit(fakeResponse({ url: "https://x.com/api/broken", throws: true }));
    page.emit(fakeResponse({ url: "https://x.com/api/ok", body: { ok: 1 } }));

    await rec.stop();

    expect(rec.captured.map((c) => c.url)).toEqual(["https://x.com/api/ok"]);
  });

  it("records method, status, contentType, resourceType and body", async () => {
    const page = new FakePage();
    const rec = recordApiTraffic(page);

    page.emit(
      fakeResponse({
        url: "https://x.com/api/q",
        method: "POST",
        resourceType: "fetch",
        body: { rows: [{ id: 7 }] },
      }),
    );

    await rec.stop();

    const c = rec.captured[0]!;
    expect(c.method).toBe("POST");
    expect(c.status).toBe(200);
    expect(c.contentType).toContain("application/json");
    expect(c.resourceType).toBe("fetch");
    expect(c.body).toEqual({ rows: [{ id: 7 }] });
  });

  it("stop() detaches the handler so later responses are not captured", async () => {
    const page = new FakePage();
    const rec = recordApiTraffic(page);

    page.emit(fakeResponse({ url: "https://x.com/api/early", body: { a: 1 } }));
    await rec.stop();

    page.emit(fakeResponse({ url: "https://x.com/api/late", body: { b: 2 } }));
    await rec.stop();

    expect(rec.captured.map((c) => c.url)).toEqual(["https://x.com/api/early"]);
  });
});

describe("findDataResponse", () => {
  const xhrHit: CapturedResponse = {
    url: "https://x.com/api/items",
    method: "GET",
    status: 200,
    contentType: "application/json",
    resourceType: "xhr",
    body: { items: [{ name: "needle-here", price: 9 }] },
  };
  const documentHit: CapturedResponse = {
    url: "https://x.com/embedded",
    method: "GET",
    status: 200,
    contentType: "application/json",
    resourceType: "other",
    body: { stuff: "needle-here too, and longer body padding padding padding" },
  };

  it("returns null when no body contains the needle", () => {
    expect(findDataResponse([xhrHit], "absent")).toBeNull();
  });

  it("returns null for empty input", () => {
    expect(findDataResponse([], "needle")).toBeNull();
  });

  it("prefers an xhr/fetch response over a non-xhr one even if the latter has a longer body", () => {
    const picked = findDataResponse([documentHit, xhrHit], "needle-here");
    expect(picked).toBe(xhrHit);
  });

  it("among xhr/fetch ties prefers the longest body", () => {
    const small: CapturedResponse = {
      url: "https://x.com/a",
      method: "GET",
      status: 200,
      contentType: "application/json",
      resourceType: "fetch",
      body: { q: "needle" },
    };
    const big: CapturedResponse = {
      url: "https://x.com/b",
      method: "GET",
      status: 200,
      contentType: "application/json",
      resourceType: "xhr",
      body: { q: "needle", extra: "x".repeat(200) },
    };
    expect(findDataResponse([small, big], "needle")).toBe(big);
  });

  it("falls back to a non-xhr response when no xhr/fetch matches", () => {
    expect(findDataResponse([documentHit], "needle-here")).toBe(documentHit);
  });
});

describe("recordApiTraffic.stop does not wait on a body that never ends (F2)", () => {
  it("returns within RECORDER_STOP_MS when a response body stays open", async () => {
    vi.useFakeTimers();
    try {
      const page = new FakePage();
      const rec = recordApiTraffic(page);
      const stream = { ...fakeResponse({ url: "https://x.test/stream" }), json: () => new Promise<never>(() => {}) };
      page.emit(stream);
      page.emit(fakeResponse({ url: "https://x.test/api", body: { ok: 1 } }));
      let done = false;
      const stopped = rec.stop().then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(RECORDER_STOP_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      await stopped;
      expect(done).toBe(true);
      expect(rec.captured.map((c) => c.url)).toEqual(["https://x.test/api"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

import { describe, it, expect } from "vitest";
import { isCacheSafeReplayRequest, replayApi, toApiTemplateMeta } from "./api-replay.js";
import type { CapturedRequest } from "./api-replay.js";

const req: CapturedRequest = {
  url: "https://api.example.com/v1/posts?limit=10",
  method: "POST",
  headers: {
    accept: "application/json",
    "content-type": "application/json",
    cookie: "session=stale-from-capture",
    authorization: "Bearer stale-token",
  },
  body: JSON.stringify({ q: "widgets" }),
};

describe("replayApi", () => {
  it("forwards method, headers and merges fresh cookies, then parses JSON", async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.url = String(url);
      seen.init = init;
      return new Response(JSON.stringify({ posts: [{ id: 1 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const result = await replayApi(req, { cookies: "session=fresh", fetchImpl });

    expect(result).toEqual({ ok: true, status: 200, data: { posts: [{ id: 1 }] } });
    expect(seen.url).toBe(req.url);
    expect(seen.init?.method).toBe("POST");
    expect(seen.init?.body).toBe(req.body);

    const headers = seen.init?.headers as Record<string, string>;
    expect(headers.accept).toBe("application/json");
    expect(headers.Cookie).toBe("session=fresh");
  });

  it("uses captured cookie header when no fresh cookies are supplied", async () => {
    let sentCookie: string | undefined;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      sentCookie = headers.Cookie ?? headers.cookie;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    await replayApi(req, { fetchImpl });
    expect(sentCookie).toBe("session=stale-from-capture");
  });

  it("returns ok:false,status:0 only when fetch throws (no HTTP response)", async () => {
    const fetchImpl = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const result = await replayApi(req, { fetchImpl });
    expect(result).toEqual({ ok: false, status: 0, data: null });
  });

  it("preserves the real HTTP status when a 2xx body is not valid JSON", async () => {
    const fetchImpl = (async () =>
      new Response("<html>not json</html>", { status: 200 })) as unknown as typeof fetch;

    const result = await replayApi(req, { fetchImpl });
    // The server answered fine (200); the body just wasn't JSON, so data is null but
    // the status is preserved rather than collapsed to the network-down sentinel (0).
    expect(result).toEqual({ ok: true, status: 200, data: null });
  });

  it("preserves a 403 status for an HTML block page so it is distinct from a network failure", async () => {
    const blockPage = (async () =>
      new Response("<html><body>Access Denied</body></html>", {
        status: 403,
      })) as unknown as typeof fetch;
    const networkDown = (async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;

    const blocked = await replayApi(req, { fetchImpl: blockPage });
    const down = await replayApi(req, { fetchImpl: networkDown });

    // A block page (403 + HTML) and a network failure both yield no data, but only the
    // former carries a real status — block-aware escalation can tell them apart.
    expect(blocked).toEqual({ ok: false, status: 403, data: null });
    expect(down).toEqual({ ok: false, status: 0, data: null });
    expect(blocked.status).not.toBe(down.status);
  });

  it("reflects a non-ok status from the response", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: "nope" }), { status: 403 })) as unknown as typeof fetch;

    const result = await replayApi(req, { fetchImpl });
    expect(result).toEqual({ ok: false, status: 403, data: { error: "nope" } });
  });
});

describe("toApiTemplateMeta", () => {
  const now = () => new Date("2026-03-01T12:00:00.000Z");

  it("builds type:'api' metadata with a deterministic generated_at", () => {
    const meta = toApiTemplateMeta("api.example.com", "api.example.com/v1/posts", req, now);
    expect(meta.type).toBe("api");
    expect(meta.domain).toBe("api.example.com");
    expect(meta.url_pattern).toBe("api.example.com/v1/posts");
    expect(meta.version).toBe(1);
    expect(meta.generated_at).toBe("2026-03-01T12:00:00.000Z");
  });

  it("omits cookie and authorization headers from the persisted request", () => {
    const meta = toApiTemplateMeta("api.example.com", "api.example.com/v1/posts", req, now);
    expect(meta.request.headers).toEqual({
      accept: "application/json",
      "content-type": "application/json",
    });
    expect(meta.request.url).toBe(req.url);
    expect(meta.request.method).toBe("POST");
    expect(meta.request.body).toBe(req.body);
  });

  it("strips cookie/authorization case-insensitively", () => {
    const upper: CapturedRequest = {
      url: "https://api.example.com/v1",
      method: "GET",
      headers: { Cookie: "a=1", Authorization: "Bearer x", "X-Trace": "keep" },
    };
    const meta = toApiTemplateMeta("api.example.com", "api.example.com/v1", upper, now);
    expect(meta.request.headers).toEqual({ "X-Trace": "keep" });
  });
});

describe("isCacheSafeReplayRequest", () => {
  it("allows explicit public bodyless GET templates", () => {
    expect(isCacheSafeReplayRequest({
      url: "https://api.example.com/items",
      method: "GET",
      headers: { accept: "application/json", "sec-fetch-mode": "cors" },
    })).toBe(true);
  });

  it.each([
    { url: "https://api.example.com/items?api_key=secret", method: "GET", headers: {} },
    { url: "https://api.example.com/items?sig=opaque", method: "GET", headers: {} },
    { url: "https://api.example.com/items", method: "GET", headers: { "X-API-Key": "secret" } },
    { url: "https://api.example.com/items", method: "GET", headers: { "X-Custom": "unknown" } },
    { url: "https://api.example.com/items", method: "POST", headers: {}, body: "{}" },
  ] satisfies CapturedRequest[])("rejects credentialed or non-public replay shape %#", (request) => {
    expect(isCacheSafeReplayRequest(request as CapturedRequest)).toBe(false);
  });

  it("strips token-like headers before persistence", () => {
    const meta = toApiTemplateMeta(
      "api.example.com",
      "api.example.com/items",
      {
        url: "https://api.example.com/items",
        method: "GET",
        headers: { "X-API-Key": "secret", "X-CSRF-Token": "csrf", accept: "application/json" },
      },
      () => new Date("2026-03-01T12:00:00.000Z"),
    );
    expect(meta.request.headers).toEqual({ accept: "application/json" });
  });
});

describe("replayApi: egress policy on the default fetch", () => {
  it("never dials a private destination (reported as no response)", async () => {
    const res = await replayApi({ url: "http://169.254.169.254/latest/meta-data/", method: "GET", headers: {} } as CapturedRequest);
    expect(res).toEqual({ ok: false, status: 0, data: null });
  });
});

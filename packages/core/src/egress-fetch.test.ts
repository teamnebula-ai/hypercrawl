import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  EgressDeniedError,
  egressFetch,
  hasEgressRouteGuard,
  installEgressRouteGuard,
  setEgressResolver,
  type EgressAddress,
} from "./egress.js";

const v4 = (address: string): EgressAddress => ({ address, family: 4 });

let server: Server;
let port = 0;
const seen: Array<{ method: string; url: string; headers: IncomingMessage["headers"]; body: string }> = [];

function handle(req: IncomingMessage, res: ServerResponse, body: string): void {
  const url = new URL(req.url ?? "/", "http://x");
  seen.push({ method: req.method ?? "", url: url.pathname + url.search, headers: req.headers, body });
  const to = url.searchParams.get("to");
  switch (url.pathname) {
    case "/ok":
      res.setHeader("content-type", "text/plain");
      res.setHeader("set-cookie", ["a=1", "b=2"]);
      res.end("hello");
      return;
    case "/json":
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ method: req.method, body }));
      return;
    case "/gzip":
      res.setHeader("content-encoding", "gzip");
      res.end(gzipSync("compressed body"));
      return;
    case "/redirect":
      res.statusCode = Number(url.searchParams.get("status") ?? 302);
      res.setHeader("location", to ?? "/ok");
      res.end();
      return;
    case "/loop":
      res.statusCode = 302;
      res.setHeader("location", "/loop");
      res.end();
      return;
    case "/empty":
      res.statusCode = 204;
      res.end();
      return;
    default:
      res.statusCode = 404;
      res.end("missing");
  }
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handle(req, res, Buffer.concat(chunks).toString()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  seen.length = 0;
  setEgressResolver(null);
  vi.unstubAllEnvs();
});

// `origin.test` and `other.test` exist only in this resolver, so a request that
// reaches the server proves the connection was pinned to the vetted address.
const resolver = async (host: string): Promise<EgressAddress[]> => {
  if (host === "origin.test" || host === "other.test") return [v4("127.0.0.1")];
  if (host === "metadata.test") return [v4("169.254.169.254")];
  if (host === "intranet.test") return [v4("10.0.0.7")];
  throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
};
const egress = { resolver, allowPrivate: false, trustedAddresses: ["127.0.0.1"] } as const;
const at = (host: string, path: string) => `http://${host}:${port}${path}`;

describe("egressFetch", () => {
  it("fetches through the pinned, vetted address", async () => {
    const res = await egressFetch(at("origin.test", "/ok"), { egress });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello");
    expect(res.url).toBe(at("origin.test", "/ok"));
    expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(seen[0]!.headers.host).toBe(`origin.test:${port}`);
  });

  it("sends method, headers and body, and decodes gzip", async () => {
    const res = await egressFetch(at("origin.test", "/json"), {
      method: "POST", headers: { "x-test": "1", "content-type": "application/json" }, body: '{"a":1}', egress,
    });
    expect(await res.json()).toEqual({ method: "POST", body: '{"a":1}' });
    expect(seen[0]!.headers["x-test"]).toBe("1");
    expect(await (await egressFetch(at("origin.test", "/gzip"), { egress })).text()).toBe("compressed body");
    expect((await egressFetch(at("origin.test", "/empty"), { egress })).status).toBe(204);
  });

  it("refuses private destinations before dialling", async () => {
    await expect(egressFetch(at("metadata.test", "/"), { egress })).rejects.toBeInstanceOf(EgressDeniedError);
    await expect(egressFetch(`http://127.0.0.1:${port}/ok`, { egress: { resolver, allowPrivate: false } }))
      .rejects.toBeInstanceOf(EgressDeniedError);
    await expect(egressFetch("file:///etc/passwd", { egress })).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  it("follows allowed redirects and re-checks every Location", async () => {
    const res = await egressFetch(at("origin.test", `/redirect?to=${encodeURIComponent(at("other.test", "/ok"))}`), { egress });
    expect(await res.text()).toBe("hello");
    expect(res.redirected).toBe(true);
    expect(res.url).toBe(at("other.test", "/ok"));

    for (const to of [at("metadata.test", "/latest/meta-data/"), "http://10.0.0.1/", at("intranet.test", "/"), "http://localhost/"]) {
      seen.length = 0;
      await expect(egressFetch(at("origin.test", `/redirect?to=${encodeURIComponent(to)}`), { egress }))
        .rejects.toBeInstanceOf(EgressDeniedError);
      expect(seen).toHaveLength(1); // only the first hop was sent
    }
  });

  it("refuses a downgrade to a non-http scheme", async () => {
    await expect(egressFetch(at("origin.test", "/redirect?to=file:///etc/passwd"), { egress }))
      .rejects.toThrow(/scheme file:/);
    await expect(egressFetch(at("origin.test", "/redirect?to=gopher://origin.test/"), { egress }))
      .rejects.toBeInstanceOf(EgressDeniedError);
  });

  it("caps redirects and honours redirect modes", async () => {
    await expect(egressFetch(at("origin.test", "/loop"), { egress })).rejects.toThrow(/more than 5 redirects/);
    expect(seen).toHaveLength(6);
    await expect(egressFetch(at("origin.test", "/loop"), { egress: { ...egress, maxRedirects: 1 } })).rejects.toThrow(/more than 1/);
    const manual = await egressFetch(at("origin.test", "/redirect?to=http://10.0.0.1/"), { redirect: "manual", egress });
    expect(manual.status).toBe(302);
    await expect(egressFetch(at("origin.test", "/redirect"), { redirect: "error", egress })).rejects.toThrow(/unexpected redirect/);
  });

  it("rewrites POST to GET on 303 and keeps it on 307; drops credentials across origins", async () => {
    await egressFetch(at("origin.test", "/redirect?status=303&to=/json"), { method: "POST", body: "x", egress });
    expect(seen.map((s) => s.method)).toEqual(["POST", "GET"]);
    seen.length = 0;
    await egressFetch(at("origin.test", "/redirect?status=307&to=/json"), { method: "POST", body: "x", egress });
    expect(seen.map((s) => [s.method, s.body])).toEqual([["POST", "x"], ["POST", "x"]]);
    seen.length = 0;
    const to = encodeURIComponent(at("other.test", "/ok"));
    await egressFetch(at("origin.test", `/redirect?to=${to}`), { headers: { authorization: "Bearer t", cookie: "s=1" }, egress });
    expect(seen[0]!.headers.authorization).toBe("Bearer t");
    expect(seen[1]!.headers.authorization).toBeUndefined();
    expect(seen[1]!.headers.cookie).toBeUndefined();
  });

  it("uses the process-wide resolver and honours aborts", async () => {
    setEgressResolver(resolver);
    await expect(egressFetch(at("metadata.test", "/"), { egress: { allowPrivate: false } })).rejects.toBeInstanceOf(EgressDeniedError);
    const controller = new AbortController();
    controller.abort();
    await expect(egressFetch(at("origin.test", "/ok"), { signal: controller.signal, egress })).rejects.toThrow(/abort/i);
  });

  it("lifts address checks, never the scheme check, under the escape hatch", async () => {
    vi.stubEnv("HYPERCRAWL_ALLOW_PRIVATE_NETWORK", "1");
    const res = await egressFetch(`http://127.0.0.1:${port}/ok`);
    expect(await res.text()).toBe("hello");
    await expect(egressFetch(`http://127.0.0.1:${port}/redirect?to=file:///etc/passwd`)).rejects.toBeInstanceOf(EgressDeniedError);
  });
});

describe("installEgressRouteGuard: Playwright navigation redirects", () => {
  const guardResolver = async (host: string): Promise<EgressAddress[]> => {
    if (host === "public.example" || host === "next.example") return [v4("93.184.216.34")];
    if (host === "evil.example") return [v4("169.254.169.254")];
    throw new Error("ENOTFOUND");
  };

  type Canned = { status: number; headers: Record<string, string> } | Error;
  /** A navigation route whose fetch answers from `chain` by URL (first entry: the request URL). */
  function navRoute(url: string, first: Canned, chain: Record<string, Canned> = {}) {
    const answer = (r: Canned) => {
      if (r instanceof Error) throw r;
      return { status: () => r.status, headers: () => r.headers, dispose: vi.fn(async () => {}) };
    };
    return {
      request: () => ({ url: () => url, isNavigationRequest: () => true, method: () => "GET", headers: () => ({ cookie: "s=1" }) }),
      abort: vi.fn(async (_code?: string) => {}),
      continue: vi.fn(async () => {}),
      fetch: vi.fn(async (o?: { url?: string; maxRedirects?: number; headers?: Record<string, string> }) => {
        if (!o?.url) return answer(first);
        const hit = chain[o.url];
        if (!hit) throw new Error(`unexpected fetch of ${o.url}`);
        return answer(hit);
      }),
      fulfill: vi.fn(async (_o: unknown) => {}),
    };
  }

  async function install() {
    let handler: ((route: ReturnType<typeof navRoute>) => Promise<void>) | undefined;
    const context = { route: async (_p: string, h: typeof handler) => { handler = h; } };
    const blocked: string[] = [];
    await installEgressRouteGuard(context, { resolver: guardResolver, allowPrivate: false, onBlocked: (u) => blocked.push(u) });
    return { handler: handler!, blocked, context };
  }

  it("walks the redirect chain hop by hop, then fulfils the first response", async () => {
    const { handler } = await install();
    const route = navRoute("https://public.example/", { status: 302, headers: { location: "https://next.example/x" } }, {
      "https://next.example/x": { status: 301, headers: { location: "/y" } },
      "https://next.example/y": { status: 200, headers: {} },
    });
    await handler(route);
    expect(route.fetch.mock.calls.map((c) => c[0]?.url)).toEqual([undefined, "https://next.example/x", "https://next.example/y"]);
    for (const [o] of route.fetch.mock.calls) expect(o?.maxRedirects).toBe(0);
    // Cookies come from the context jar per hop, never copied across hosts.
    expect(route.fetch.mock.calls[1]![0]!.headers).not.toHaveProperty("cookie");
    expect(route.fulfill).toHaveBeenCalledTimes(1);
    expect((route.fulfill.mock.calls[0]![0] as { response: { status(): number } }).response.status()).toBe(302);
    expect(route.continue).not.toHaveBeenCalled();

    const plain = navRoute("https://public.example/page", { status: 200, headers: {} });
    await handler(plain);
    expect(plain.fetch).toHaveBeenCalledTimes(1);
    expect(plain.fulfill).toHaveBeenCalledTimes(1);
  });

  it("refuses a later hop that redirects to a refused address, without sending it", async () => {
    const { handler, blocked } = await install();
    const route = navRoute("https://public.example/", { status: 302, headers: { location: "https://next.example/x" } }, {
      "https://next.example/x": { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } },
    });
    await handler(route);
    expect(route.fetch).toHaveBeenCalledTimes(2);
    expect(route.abort).toHaveBeenCalledWith("blockedbyclient");
    expect(route.fulfill).not.toHaveBeenCalled();
    expect(blocked).toEqual(["http://169.254.169.254/latest/meta-data/"]);
  });

  it("aborts a redirect loop", async () => {
    const { handler } = await install();
    const loop = { status: 302, headers: { location: "https://public.example/" } };
    const route = navRoute("https://public.example/", loop, { "https://public.example/": loop });
    await handler(route);
    expect(route.abort).toHaveBeenCalledWith("failed");
    expect(route.fetch).toHaveBeenCalledTimes(10);
  });

  it("refuses a 3xx whose Location is a refused address, before the browser sends it", async () => {
    const { handler, blocked } = await install();
    for (const location of ["http://169.254.169.254/latest/meta-data/", "https://evil.example/", "file:///etc/passwd", "http://[::1]/"]) {
      const route = navRoute("https://public.example/", { status: 301, headers: { location } });
      await handler(route);
      expect(route.abort).toHaveBeenCalledWith("blockedbyclient");
      expect(route.fulfill).not.toHaveBeenCalled();
    }
    expect(blocked).toHaveLength(4);
  });

  it("hands an unreachable-from-here first hop to the browser, and aborts other failures", async () => {
    const { handler } = await install();
    // e.g. the browser maps the name with --host-resolver-rules; nothing was sent yet.
    const dns = navRoute("https://public.example/", new Error("getaddrinfo ENOTFOUND public.example"));
    await handler(dns);
    expect(dns.continue).toHaveBeenCalled();
    expect(dns.abort).not.toHaveBeenCalled();

    const reset = navRoute("https://public.example/", new Error("read ECONNRESET"));
    await handler(reset);
    expect(reset.abort).toHaveBeenCalledWith("connectionreset");
    expect(reset.continue).not.toHaveBeenCalled();
  });

  it("keeps subresources on the cheap continue path", async () => {
    const { handler } = await install();
    const route = navRoute("https://public.example/app.js", { status: 200, headers: {} });
    route.request = () => ({ url: () => "https://public.example/app.js", isNavigationRequest: () => false, method: () => "GET", headers: () => ({ cookie: "" }) });
    await handler(route);
    expect(route.continue).toHaveBeenCalled();
    expect(route.fetch).not.toHaveBeenCalled();
  });

  it("checks WebSocket handshakes when routeWebSocket is available", async () => {
    let wsHandler: ((ws: unknown) => Promise<void>) | undefined;
    const context = {
      route: async () => {},
      routeWebSocket: vi.fn(async (_p: RegExp, h: typeof wsHandler) => { wsHandler = h; }),
    };
    await installEgressRouteGuard(context, { resolver: guardResolver, allowPrivate: false });
    const ws = (url: string) => ({ url: () => url, connectToServer: vi.fn(), close: vi.fn(async () => {}) });
    const good = ws("wss://public.example/socket");
    await wsHandler!(good);
    expect(good.connectToServer).toHaveBeenCalled();
    const bad = ws("ws://evil.example/socket");
    await wsHandler!(bad);
    expect(bad.close).toHaveBeenCalledWith({ code: 1008, reason: "egress denied" });
    expect(bad.connectToServer).not.toHaveBeenCalled();
  });

  it("marks guarded targets", async () => {
    const { context } = await install();
    expect(hasEgressRouteGuard(context)).toBe(true);
    expect(hasEgressRouteGuard({})).toBe(false);
    const bare = {};
    await installEgressRouteGuard(bare, { allowPrivate: false });
    expect(hasEgressRouteGuard(bare)).toBe(false);
  });
});

describe("installEgressRouteGuard: navigation fetch-through switch", () => {
  const resolver = async (): Promise<EgressAddress[]> => [v4("93.184.216.34")];
  const route = () => ({
    request: () => ({ url: () => "https://public.example/", isNavigationRequest: () => true }),
    abort: vi.fn(async () => {}),
    continue: vi.fn(async () => {}),
    fetch: vi.fn(async () => ({ status: () => 200, headers: () => ({}) })),
    fulfill: vi.fn(async () => {}),
  });

  it.each([
    ["option", { navigationFetch: false }, undefined],
    ["env", {}, "0"],
  ])("falls back to continue when turned off by %s", async (_label, extra, env) => {
    if (env) vi.stubEnv("HYPERCRAWL_EGRESS_NAVIGATION_FETCH", env);
    let handler: ((r: ReturnType<typeof route>) => Promise<void>) | undefined;
    await installEgressRouteGuard({ route: async (_p: string, h: typeof handler) => { handler = h; } }, { resolver, allowPrivate: false, ...extra });
    const r = route();
    await handler!(r);
    expect(r.continue).toHaveBeenCalled();
    expect(r.fetch).not.toHaveBeenCalled();
  });
});

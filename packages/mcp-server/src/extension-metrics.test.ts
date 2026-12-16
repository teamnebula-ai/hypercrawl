import { createServer, request, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExtensionRing, extensionEventsInput, extensionRing, reasonForStatus, trackExtensionRequest } from "./extension-metrics.js";
import { registerOpsTools, EventRing } from "./ops-tools.js";

const ORIGIN = "chrome-extension://pfkfbmkdpjfaeeleebiggmainkhijdlb";
const servers: Server[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const s of servers.splice(0)) s.close(); });

describe("ExtensionRing", () => {
  it("reports the error rate, reasons and times, overall and per flow", () => {
    const ring = new ExtensionRing();
    for (const ms of [100, 200, 300]) ring.attempt({ name: "save_login", at: 1_000, ms, version: "0.9.3", site: "reddit.com" });
    ring.attempt({ name: "save_login", at: 500, ms: 9_000, reason: "forbidden", version: "0.9.3", site: "reddit.com" });
    ring.attempt({ name: "scrape_page", at: 2_000, ms: 50, version: "0.9.3" });
    const { attempts, requests } = ring.summary();
    expect(attempts).toMatchObject({
      since: new Date(500).toISOString(), total: 5, failed: 1, errorRate: 0.2, p50Ms: 200, p95Ms: 9_000,
      reasons: { forbidden: 1 }, failingSites: { "reddit.com": 1 },
    });
    expect(attempts.byFlow.save_login).toMatchObject({ total: 4, errorRate: 0.25 });
    expect(attempts.byFlow.scrape_page).toMatchObject({ total: 1, errorRate: 0, p95Ms: 50 });
    expect(requests).toMatchObject({ since: null, total: 0, errorRate: 0, p50Ms: 0, p95Ms: 0 });
  });

  it("keeps only the newest samples", () => {
    const ring = new ExtensionRing(2);
    for (const at of [1, 2, 3]) ring.request({ name: "save_login", at, ms: at });
    expect(ring.summary().requests).toMatchObject({ total: 2, since: new Date(2).toISOString() });
  });
});

describe("reasonForStatus", () => {
  it.each([[200, undefined], [204, undefined], [401, "unauthorized"], [403, "forbidden"], [422, "not_signed_in"], [429, "rate_limited"], [503, "server_error"], [418, "other"]])(
    "%i is %s", (status, reason) => { expect(reasonForStatus(status)).toBe(reason); });
});

describe("extension event body", () => {
  const event = { flow: "save_login", at: 1, ms: 5, reason: "network", site: "reddit.com" };
  const ok = (e: object) => extensionEventsInput.safeParse({ version: "0.9.3", events: [e] }).success;
  it("accepts listed fields and refuses anything that could carry page or login data", () => {
    expect(ok(event)).toBe(true);
    expect(ok({ ...event, reason: "cookie=secret" })).toBe(false);
    expect(ok({ ...event, site: "https://reddit.com/u/someone" })).toBe(false);
    expect(ok({ ...event, message: "free text" })).toBe(false);
    expect(ok({ ...event, flow: "scrape_page" })).toBe(false);
  });
});

describe("trackExtensionRequest", () => {
  async function serve(status: number | "hang", tenant: string | undefined) {
    const server = createServer((req, res) => {
      trackExtensionRequest(req, res, async () => tenant);
      if (status !== "hang") { res.statusCode = status; res.end("{}"); }
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as { port: number }).port;
  }
  const send = (port: number, opts: { origin?: string; path?: string; abortAfter?: number; version?: string } = {}) => new Promise<void>((resolve) => {
    const req = request({ host: "127.0.0.1", port, path: opts.path ?? "/v1/sessions", method: "POST", headers: {
      ...(opts.origin === "" ? {} : { origin: opts.origin ?? ORIGIN }), authorization: "Bearer hc_secret", ...(opts.version ? { "x-hypercrawl-extension": opts.version } : {}),
    } }, (res) => { res.resume(); res.on("end", resolve); });
    req.on("error", () => resolve());
    req.end("{}");
    if (opts.abortAfter) setTimeout(() => req.destroy(), opts.abortAfter);
  });
  const requests = (tenant: string) => extensionRing(tenant).summary().requests;

  it("counts a refused save for the key's tenant and logs it without the key", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const tenant = crypto.randomUUID();
    await send(await serve(403, tenant), { version: "0.9.3" });
    await vi.waitFor(() => expect(requests(tenant)).toMatchObject({ total: 1, errorRate: 1, reasons: { forbidden: 1 } }));
    expect(requests(tenant).byVersion["0.9.3"]).toMatchObject({ total: 1 });
    expect(log.mock.calls.flat().join()).toContain('"reason":"forbidden"');
    expect(log.mock.calls.flat().join()).not.toContain("hc_secret");
  });

  it("counts a popup that closed before the answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const tenant = crypto.randomUUID();
    await send(await serve("hang", tenant), { abortAfter: 50 });
    await vi.waitFor(() => expect(requests(tenant).reasons).toEqual({ closed: 1 }));
  });

  it("ignores other callers and routes, and gives an unknown key's failures to nobody", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const tenant = crypto.randomUUID();
    const port = await serve(200, tenant);
    await send(port, { origin: "" });
    await send(port, { origin: "https://evil.example" });
    await send(port, { path: "/v1/crawl" });
    expect(log).not.toHaveBeenCalled();
    await send(await serve(401, undefined));
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    expect(requests(tenant).total).toBe(0);
  });
});

describe("hypercrawl_metrics", () => {
  it("adds the extension's numbers beside the acquisition rollup", async () => {
    let run: (() => Promise<{ content: Array<{ text: string }> }>) | undefined;
    const ring = new ExtensionRing();
    ring.request({ name: "save_login", at: 1, ms: 5, reason: "forbidden" });
    registerOpsTools({ registerTool: (name: string, _c: unknown, handler: typeof run) => { if (name === "hypercrawl_metrics") run = handler; } } as never,
      { ring: new EventRing(), extension: ring, version: "t" });
    const out = JSON.parse((await run!()).content[0]!.text);
    expect(out).toMatchObject({ total: 0, successRate: 0, extension: { requests: { total: 1, errorRate: 1 } } });
  });
});

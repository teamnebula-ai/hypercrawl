import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import WebSocket from "ws";
import { mkdtemp, writeFile, chmod, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeLinkedInReadUrl, type Cookie } from "./protocol.js";
import { CollectorConfigSchema, readCollectorConfig, startCollectorBroker, type CollectorBroker } from "./collector.js";
import type { LinkedInLocalEngine } from "./linkedin-local.js";

const config = { extensionId: "abcdefghijklmnopabcdefghijklmnop", token: "t".repeat(48), tenant: "local" as const, port: 9867 };
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture(timeoutMs = 500) {
  const broker = await startCollectorBroker(config, { port: 0, timeoutMs });
  cleanup.push(() => broker.stop());
  return broker;
}
function connect(broker: CollectorBroker, origin: string | undefined = `chrome-extension://${config.extensionId}`): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${broker.port}/`, origin ? { origin } : {});
  return new Promise((resolve, reject) => { socket.once("open", () => resolve(socket)); socket.once("error", reject); });
}
function post(broker: CollectorBroker, value: unknown = { url: "https://www.linkedin.com/feed/" }, headers = {}) {
  return fetch(`http://127.0.0.1:${broker.port}/page`, {
    method: "POST", body: JSON.stringify(value),
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json", ...headers },
  });
}
const page = (url: string) => ({ url, title: "Feed", html: "<main>Signed in page</main>", text: "Signed in page", authenticated: true, source: "chrome-profile" });

describe("Collector navigation allowlist", () => {
  it("normalizes only supported LinkedIn read pages", () => {
    expect(normalizeLinkedInReadUrl("https://linkedin.com/in/example")).toBe("https://www.linkedin.com/in/example/");
    expect(normalizeLinkedInReadUrl("https://www.linkedin.com/mynetwork/grow/")).toBe("https://www.linkedin.com/mynetwork/grow/");
    for (const url of ["https://evil.test/feed/", "http://linkedin.com/feed/", "https://linkedin.com:443/feed/", "https://linkedin.com/feed/?x=y", "https://linkedin.com/feed/#auth", "https://linkedin.com/logout", "https://linkedin.com/messaging/", "https://linkedin.com/in/a%2fb", "https://user@linkedin.com/feed/", "https://linkedin.com/checkpoint/", "https://linkedin.com/settings/"]) {
      expect(() => normalizeLinkedInReadUrl(url), url).toThrow();
    }
  });
});

describe("Collector broker", () => {
  it("rejects absent/foreign WS Origins without displacing the approved extension", async () => {
    const broker = await fixture();
    await expect(connect(broker, "https://evil.test")).rejects.toThrow("403");
    await expect(connect(broker, "")).rejects.toThrow("403");
    const ws = await connect(broker);
    await expect(connect(broker)).rejects.toThrow("403");
    expect(broker.connected()).toBe(true);
    ws.on("message", raw => { const req = JSON.parse(String(raw)); ws.send(JSON.stringify({ id: req.id, ok: true, result: page(req.url) })); });
    expect((await post(broker)).status).toBe(200);
  });
  it("requires bearer auth and rejects browser fetches and unexpected bodies", async () => {
    const broker = await fixture();
    expect((await post(broker, {}, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post(broker, {}, { origin: "https://evil.test" })).status).toBe(401);
    expect((await post(broker, { url: "https://linkedin.com/logout" })).status).toBe(400);
    expect((await post(broker, { url: "https://linkedin.com/feed/", cookies: true })).status).toBe(400);
    expect((await post(broker, { url: "x".repeat(9000) })).status).toBe(400);
    expect((await post(broker)).status).toBe(503);
  });
  it("serializes multiple clients and returns only validated page fields", async () => {
    const broker = await fixture();
    const ws = await connect(broker);
    let running = 0;
    let maxRunning = 0;
    ws.on("message", raw => {
      const req = JSON.parse(String(raw));
      expect(req.type).toBe("page.read");
      running += 1; maxRunning = Math.max(maxRunning, running);
      setTimeout(() => { running -= 1; ws.send(JSON.stringify({ id: req.id, ok: true, result: { ...page(req.url), unexpected: "discarded" } })); }, 20);
    });
    const responses = await Promise.all([post(broker), post(broker), post(broker)]);
    expect(maxRunning).toBe(1);
    for (const response of responses) expect(await response.json()).toEqual(page("https://www.linkedin.com/feed/"));
    expect(broker.connected()).toBe(true);
  });
  it("never navigates a queued request after its HTTP caller disconnects", async () => {
    const broker = await fixture();
    const ws = await connect(broker);
    const seen: Array<{ id: string; url: string }> = [];
    ws.on("message", raw => { seen.push(JSON.parse(String(raw))); });
    const first = post(broker);
    await new Promise(resolve => setTimeout(resolve, 20));
    const controller = new AbortController();
    const second = fetch(`http://127.0.0.1:${broker.port}/page`, {
      method: "POST", signal: controller.signal,
      body: JSON.stringify({ url: "https://www.linkedin.com/in/cancelled/" }),
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    });
    const rejected = expect(second).rejects.toThrow();
    await new Promise(resolve => setTimeout(resolve, 20));
    controller.abort();
    await rejected;
    await new Promise(resolve => setTimeout(resolve, 10));
    ws.send(JSON.stringify({ id: seen[0]!.id, ok: true, result: page(seen[0]!.url) }));
    expect((await first).status).toBe(200);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(seen.map(req => req.url)).toEqual(["https://www.linkedin.com/feed/"]);
  });
  it("fails closed on login walls, cross-page redirects, and oversized page payloads", async () => {
    const broker = await fixture();
    const ws = await connect(broker);
    const results = [
      { ...page("https://www.linkedin.com/feed/"), authenticated: false },
      page("https://www.linkedin.com/in/different/"),
      { ...page("https://www.linkedin.com/feed/"), html: "x".repeat(1_048_577) },
    ];
    ws.on("message", raw => { const req = JSON.parse(String(raw)); ws.send(JSON.stringify({ id: req.id, ok: true, result: results.shift() })); });
    for (let i = 0; i < 3; i++) expect((await post(broker)).status).toBe(503);
  });
  it("times out safely and suppresses arbitrary extension error text", async () => {
    const broker = await fixture(30);
    const ws = await connect(broker);
    expect(await (await post(broker)).json()).toEqual({ error: "collector_timeout" });
    ws.on("message", raw => { const req = JSON.parse(String(raw)); ws.send(JSON.stringify({ id: req.id, ok: false, error: "secret: must never reach caller" })); });
    expect(await (await post(broker)).json()).toEqual({ error: "collector_read_failed" });
  });
  it("disconnects pending work, permits a later extension reconnect, and closes idempotently", async () => {
    const broker = await fixture();
    const ws = await connect(broker);
    ws.on("message", () => ws.close());
    expect(await (await post(broker)).json()).toEqual({ error: "collector_unavailable" });
    const next = await connect(broker);
    next.on("message", raw => { const req = JSON.parse(String(raw)); next.send(JSON.stringify({ id: req.id, ok: true, result: page(req.url) })); });
    expect((await post(broker)).status).toBe(200);
    await Promise.all([broker.stop(), broker.stop()]);
    expect(broker.connected()).toBe(false);
  });
  it("keeps the MV3 worker active with JSON pings and removes unresponsive workers", async () => {
    const broker = await startCollectorBroker(config, { port: 0, heartbeatMs: 10 });
    cleanup.push(() => broker.stop());
    const ws = await connect(broker);
    const frames: string[] = [];
    ws.on("message", raw => {
      const req = JSON.parse(String(raw)); frames.push(req.type);
      ws.send(JSON.stringify({ id: req.id, ok: true, result: { pong: true } }));
    });
    await new Promise(resolve => setTimeout(resolve, 45));
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(frames.every(type => type === "ping")).toBe(true);
    expect(broker.connected()).toBe(true);
    ws.removeAllListeners("message");
    await new Promise<void>(resolve => ws.once("close", () => resolve()));
    expect(broker.connected()).toBe(false);
  });
});

describe("Collector local configuration", () => {
  it("accepts only an owned 0600 regular config and does not reveal malformed input", async () => {
    const dir = await mkdtemp(join(tmpdir(), "collector-test-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "collector.json");
    await writeFile(path, JSON.stringify(config), { mode: 0o600 });
    expect(await readCollectorConfig(path)).toEqual(config);
    await chmod(path, 0o644);
    await expect(readCollectorConfig(path)).rejects.toThrow("0600");
    await chmod(path, 0o600);
    await symlink(path, join(dir, "link"));
    await expect(readCollectorConfig(join(dir, "link"))).rejects.toThrow();
    await writeFile(path, "malformed-secret-value");
    await expect(readCollectorConfig(path)).rejects.toThrow("Invalid Collector config JSON");
  });
});

it.each([
  "https://www.linkedin.com/feed/update/urn:li:activity:123456789/",
  "https://www.linkedin.com/mynetwork/invitation-manager/received/",
  "https://www.linkedin.com/company/team-nebula/admin/dashboard/",
])("allows LinkedIn operational page reads %s", (url) => {
  expect(normalizeLinkedInReadUrl(url)).toBe(url);
});

describe("Collector broker with the local LinkedIn engine", () => {
  const profile = "https://www.linkedin.com/in/example/";
  const localPage = (url: string) => ({ ...page(url), source: "local-browser" as const, authenticated: true as const });
  let asked: () => Promise<Cookie[]>;
  async function withEngine(over: { readPage?: Mock<LinkedInLocalEngine["readPage"]> } = {}) {
    const engine = { supports: (url: string) => url === profile, readPage: vi.fn(async (url: string) => localPage(url)),
      search: vi.fn<LinkedInLocalEngine["search"]>(async () => ({ url: "https://www.linkedin.com/search/results/people/?keywords=x", results: [{ title: "Jane", url: profile }] })), stop: vi.fn(async () => {}), ...over };
    const broker = await startCollectorBroker(config, { port: 0, timeoutMs: 500, linkedin: login => { asked = login; return engine; } });
    cleanup.push(() => broker.stop());
    return { engine, broker };
  }
  const search = (broker: CollectorBroker, value: unknown, headers = {}) => fetch(`http://127.0.0.1:${broker.port}/linkedin-search`, {
    method: "POST", body: JSON.stringify(value), headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json", ...headers } });

  it("uses Chrome when it answers, and the engine only when Chrome cannot", async () => {
    const { engine, broker } = await withEngine();
    expect(await (await post(broker, { url: profile })).json()).toEqual(localPage(profile));
    const ws = await connect(broker);
    let reply: object = { ok: true, result: page(profile) };
    ws.on("message", raw => ws.send(JSON.stringify({ id: JSON.parse(String(raw)).id, ...reply })));
    expect(await (await post(broker, { url: profile })).json()).toEqual(page(profile));
    expect(engine.readPage).toHaveBeenCalledTimes(1);
    reply = { ok: false, error: "collector_auth_required" };
    expect(await (await post(broker, { url: profile })).json()).toEqual(localPage(profile));
    reply = { ok: false, error: "collector_page_too_large" };
    expect((await post(broker, { url: profile })).status).toBe(503);
    expect(engine.readPage).toHaveBeenCalledTimes(2);
  });
  it("leaves pages the engine cannot read to the server profile, and passes on its own failures", async () => {
    const { engine, broker } = await withEngine({ readPage: vi.fn(async () => { throw new Error("linkedin_local_daily_limit"); }) });
    const feed = await post(broker);
    expect([feed.status, await feed.json()]).toEqual([503, { error: "collector_unavailable" }]);
    expect(engine.readPage).not.toHaveBeenCalled();
    const limited = await post(broker, { url: profile });
    expect([limited.status, await limited.json()]).toEqual([503, { error: "linkedin_local_daily_limit" }]);
  });
  it("answers 404 for a profile LinkedIn does not have, so no other route retries it", async () => {
    const { broker } = await withEngine({ readPage: vi.fn(async () => { throw new Error("linkedin_not_found"); }) });
    expect((await post(broker, { url: profile })).status).toBe(404);
  });
  it("searches behind the same gates, with a closed set of arguments", async () => {
    const { engine, broker } = await withEngine();
    expect(await (await search(broker, { kind: "people", keywords: "Jane Doe" })).json()).toMatchObject({ results: [{ title: "Jane", url: profile }] });
    expect(engine.search.mock.calls[0]!.slice(0, 2)).toEqual(["people", "Jane Doe"]);
    for (const bad of [{ kind: "messages", keywords: "x" }, { kind: "people", keywords: "" }, { kind: "people", keywords: "x".repeat(201) }, { kind: "people", keywords: "x", tool: "send_message" }]) {
      expect((await search(broker, bad)).status).toBe(400);
    }
    expect((await search(broker, { kind: "people", keywords: "x" }, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await search(broker, { kind: "people", keywords: "x" }, { origin: "https://evil.test" })).status).toBe(401);
    expect(engine.search).toHaveBeenCalledTimes(1);
  });
  it("gets the saved login from the extension only, and has no route that returns it", async () => {
    const { broker } = await withEngine();
    await expect(asked()).rejects.toThrow("collector_unavailable");
    const ws = await connect(broker);
    const login = [{ name: "li_at", value: "fixture-secret", domain: ".linkedin.com", path: "/" }];
    let reply: object = { ok: true, result: login };
    const seen: unknown[] = [];
    ws.on("message", raw => { const { id, ...request } = JSON.parse(String(raw)); seen.push(request); ws.send(JSON.stringify({ id, ...reply })); });
    expect(await asked()).toEqual(login);
    expect(seen).toEqual([{ type: "linkedin.login" }]);
    reply = { ok: true, result: [{ ...login[0], domain: ".evil.test" }] };
    await expect(asked()).rejects.toThrow();
    reply = { ok: false, error: "collector_not_enabled" };
    await expect(asked()).rejects.toThrow("collector_not_enabled");
    for (const path of ["linkedin-login", "linkedin.login", "cookies"]) {
      expect((await fetch(`http://127.0.0.1:${broker.port}/${path}`, { method: "POST", body: "{}", headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" } })).status).toBe(404);
    }
  });
  it("has no search route without the engine, and stops the engine with the broker", async () => {
    expect((await search(await fixture(), { kind: "people", keywords: "x" })).status).toBe(404);
    const { engine, broker } = await withEngine();
    await broker.stop();
    expect(engine.stop).toHaveBeenCalledTimes(1);
  });
  it("accepts the engine settings only with an absolute command and a bounded limit", () => {
    expect(CollectorConfigSchema.parse({ ...config, linkedinMcp: { command: "/opt/uvx" } }).linkedinMcp).toEqual({ command: "/opt/uvx", dailyLimit: 80 });
    expect(CollectorConfigSchema.parse(config).linkedinMcp).toBeUndefined();
    for (const linkedinMcp of [{ command: "uvx" }, { command: "/opt/uvx", dailyLimit: 0 }, { command: "/opt/uvx", dailyLimit: 500 }, { command: "/opt/uvx", args: ["x"] }]) {
      expect(CollectorConfigSchema.safeParse({ ...config, linkedinMcp }).success).toBe(false);
    }
  });
});

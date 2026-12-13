import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "playwright";
import { withDrivablePage } from "./browser.js";
import { __resetEnvProxyPool, nextEnvProxy } from "./proxy.js";
import { getBackend } from "./backend/registry.js";

const A = "http://proxy-a.test:8000";
const B = "http://proxy-b.test:8000";
const URL = "https://social.example/people";

function emitter() {
  const listeners = new Map<string, Array<(value: never) => unknown>>();
  return {
    on: vi.fn((event: string, listener: (value: never) => unknown) => {
      const handlers = listeners.get(event) ?? [];
      handlers.push(listener);
      listeners.set(event, handlers);
    }),
    emit: async (event: string, value: unknown) => {
      for (const handler of listeners.get(event) ?? []) await handler(value as never);
    },
  };
}

function fakePage() {
  const events = emitter();
  const frame = {};
  const page = { ...events, mainFrame: () => frame, close: vi.fn(), route: vi.fn() };
  const request = (url = URL, main = true, navigation = true, error = "net::ERR_TUNNEL_CONNECTION_FAILED") => ({
    url: () => url,
    frame: () => main ? frame : {},
    isNavigationRequest: () => navigation,
    failure: () => ({ errorText: error }),
  });
  return {
    page,
    failure: (url = URL, main = true, navigation = true, error?: string) =>
      events.emit("requestfailed", request(url, main, navigation, error)),
    response: (url = URL, status = 200, main = true, navigation = true, cached = false, serviceWorker = false) =>
      events.emit("response", {
        url: () => url, status: () => status, request: () => request(url, main, navigation),
        fromCache: () => cached, fromServiceWorker: () => serviceWorker,
      }),
  };
}

function fakeContext(page = fakePage().page) {
  return {
    ...emitter(),
    newPage: vi.fn().mockResolvedValue(page),
    pages: () => [page],
    addInitScript: vi.fn(),
    close: vi.fn(),
  };
}

describe("drivable browser proxy feedback", () => {
  beforeEach(() => {
    __resetEnvProxyPool();
    vi.stubEnv("HYPERCRAWL_PROXY", "");
    vi.stubEnv("HYPERCRAWL_PROXIES", `${A},${B}`);
    vi.stubEnv("HYPERCRAWL_CB_FAILURE_THRESHOLD", "3");
    vi.stubEnv("HYPERCRAWL_CB_RESET_MS", "60000");
    vi.stubEnv("HYPERCRAWL_BROWSER_CDP", "");
    vi.stubEnv("HYPERCRAWL_BLOCK_RESOURCES", "");
    vi.stubEnv("HYPERCRAWL_PROXY_BYPASS", ".gov,.mil");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    __resetEnvProxyPool();
  });

  async function openInjected() {
    const fake = fakePage();
    const context = fakeContext(fake.page);
    const browser = { newContext: vi.fn().mockResolvedValue(context) } as unknown as Browser;
    await withDrivablePage({ browser });
    return { ...fake, context, browser };
  }

  async function openBackend(backendId: "playwright" | "puppeteer") {
    const fake = fakePage();
    const context = fakeContext(fake.page);
    Object.assign(fake.page, backendId === "playwright"
      ? { context: () => context }
      : { browserContext: () => context });
    vi.spyOn(getBackend(backendId), "openDrivable").mockResolvedValue({
      rawPage: fake.page, page: fake.page as never, close: async () => {},
    });
    await withDrivablePage({ backend: backendId });
    return { ...fake, context };
  }

  const expectATripped = () => expect([nextEnvProxy(), nextEnvProxy()]).toEqual([B, B]);
  const expectAHealthy = () => expect([nextEnvProxy(), nextEnvProxy()]).toEqual([B, A]);

  it("reports main-document tunnel failures against the exit selected at open", async () => {
    const { failure, browser } = await openInjected();
    for (let i = 0; i < 3; i++) await failure();
    expectATripped();
    expect(browser.newContext).toHaveBeenCalledTimes(1);
  });

  it("ignores subresource, subframe, and unrelated navigation errors", async () => {
    const { failure } = await openInjected();
    for (let i = 0; i < 3; i++) {
      await failure(URL, true, false);
      await failure(URL, false, true);
      await failure(URL, true, true, "net::ERR_NAME_NOT_RESOLVED");
    }
    expectAHealthy();
  });

  it("ignores a navigation with an unavailable frame without throwing into the emitter", async () => {
    const { page } = await openInjected();
    const request = {
      isNavigationRequest: () => true,
      frame: () => { throw new Error("frame not available"); },
    };
    await expect(page.emit("requestfailed", request)).resolves.toBeUndefined();
    await expect(page.emit("response", { request: () => request })).resolves.toBeUndefined();
    expectAHealthy();
  });

  it("uses a proxied main-document response to clear a partial failure count", async () => {
    const { failure, response } = await openInjected();
    await failure();
    await failure();
    await response();
    await failure();
    await failure();
    expectAHealthy();
  });

  it("does not heal the proxy after a direct bypass or a subresource response", async () => {
    const { failure, response } = await openInjected();
    await failure();
    await failure();
    // This browser retains the bypass list it launched with.
    vi.stubEnv("HYPERCRAWL_PROXY_BYPASS", "");
    await response("https://records.gov/search");
    await response(URL, 200, true, false);
    await response(URL, 200, false, true);
    await failure();
    expectATripped();
  });

  it("does not treat a target HTTP block or bypass error as a proxy tunnel failure", async () => {
    const { failure, response } = await openInjected();
    for (let i = 0; i < 3; i++) {
      await response(URL, 403);
      await failure("https://records.gov/search");
    }
    expectAHealthy();
  });

  it("does not let a target HTTP block clear prior tunnel failures", async () => {
    const { failure, response } = await openInjected();
    await failure();
    await failure();
    await response(URL, 403);
    await failure();
    expectATripped();
  });

  it.each(["cache", "service-worker"])("does not heal the proxy from a %s response", async (source) => {
    const { failure, response } = await openInjected();
    await failure();
    await failure();
    await response(URL, 200, true, true, source === "cache", source === "service-worker");
    await failure();
    expectATripped();
  });

  it.each([
    "http://localhost/", "http://app.localhost/", "http://127.0.0.1/", "http://[::1]/",
    "http://169.254.1.2/", "http://[fe80::1]/",
  ])("does not heal a Puppeteer proxy from implicitly bypassed %s", async (url) => {
    const { failure, response } = await openBackend("puppeteer");
    await failure();
    await failure();
    await response(url);
    await failure();
    expectATripped();
  });

  it.each(["playwright", "puppeteer"] as const)("credits %s loopback traffic when implicit bypass is disabled", async (backend) => {
    if (backend === "puppeteer") vi.stubEnv("HYPERCRAWL_PROXY_BYPASS", "<-loopback>");
    const { failure, response } = await openBackend(backend);
    await failure();
    await failure();
    await response("http://localhost/");
    await failure();
    expectAHealthy();
  });

  it("observes new Playwright tabs on the same owned context", async () => {
    const { context } = await openInjected();
    const tab = fakePage();
    await context.emit("page", tab.page);
    for (let i = 0; i < 3; i++) await tab.failure();
    expectATripped();
  });

  it("does not double-count a page encountered again through a context event", async () => {
    const { context, page, failure } = await openInjected();
    await context.emit("page", page);
    await failure();
    await failure();
    expectAHealthy();
  });

  it("observes a persistent profile's initial page", async () => {
    const fake = fakePage();
    const context = fakeContext(fake.page);
    vi.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context as never);
    await withDrivablePage({ userDataDir: "/tmp/test-profile" });
    for (let i = 0; i < 3; i++) await fake.failure();
    expectATripped();
  });

  it.each(["playwright", "puppeteer"] as const)("observes the %s backend's owned page and later tabs", async (backendId) => {
    const { context, failure } = await openBackend(backendId);
    const tab = fakePage();
    await context.emit(backendId === "playwright" ? "page" : "targetcreated",
      backendId === "playwright" ? tab.page : { type: () => "page", page: async () => tab.page });
    await failure();
    await tab.failure();
    await tab.failure();
    expectATripped();
  });

  it("does not assign the configured pool to an externally owned CDP browser", async () => {
    const fake = fakePage();
    const context = fakeContext(fake.page);
    const attach = vi.fn().mockResolvedValue({ contexts: () => [context], close: vi.fn() });
    await withDrivablePage({ cdpUrl: "http://localhost:9222", browserFactory: attach });
    // CDP owns its routing; env proxy selection and feedback cannot describe it.
    // (The egress route guard watches "request" for redirect hops; that is not feedback.)
    const events = (fake.page.on as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => c[0]);
    expect(events).not.toContain("response");
    expect(events).not.toContain("requestfailed");
    expect(nextEnvProxy()).toBe(A);
  });
});

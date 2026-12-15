/**
 * The CDP `Fetch` egress guard against fake CDP sessions: mechanism selection per
 * backend (browser target vs page), Fetch.enable patterns, continue / fail decisions
 * per paused request (each redirect hop arrives as its own pause), header rewriting,
 * the union of policies on a shared browser, and the route fallback.
 */
import { describe, expect, it, vi } from "vitest";
import {
  egressGuardMechanism,
  hasEgressRouteGuard,
  installEgressRouteGuard,
  markExternalBrowser,
  type EgressAddress,
} from "./egress.js";

type Listener = (params: unknown) => void;

function fakeSession() {
  const listeners = new Map<string, Listener[]>();
  const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  return {
    sent,
    send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      sent.push({ method, ...(params ? { params } : {}) });
      return {};
    }),
    on: (event: string, l: Listener) => {
      listeners.set(event, [...(listeners.get(event) ?? []), l]);
    },
    emit(event: string, params: unknown) {
      for (const l of listeners.get(event) ?? []) l(params);
    },
  };
}

type FakeSession = ReturnType<typeof fakeSession>;

const resolver = async (host: string): Promise<EgressAddress[]> =>
  host === "internal.example" ? [{ address: "10.0.0.5", family: 4 }] : [{ address: "93.184.216.34", family: 4 }];

const flush = () => new Promise((r) => setTimeout(r, 10));

function paused(session: FakeSession, requestId: string, url: string, headers: Record<string, string> = {}): void {
  session.emit("Fetch.requestPaused", { requestId, request: { url, method: "GET", headers }, resourceType: "Document" });
}

function decisions(session: FakeSession) {
  return session.sent.filter((s) => s.method === "Fetch.continueRequest" || s.method === "Fetch.failRequest");
}

function playwrightBrowser(session: FakeSession) {
  return { newBrowserCDPSession: vi.fn(async () => session) };
}

function playwrightContext(browser: object | null, pageSession?: FakeSession) {
  const handlers = new Map<string, Array<(arg: unknown) => void>>();
  return {
    browser: () => browser,
    pages: () => [] as unknown[],
    newCDPSession: vi.fn(async () => pageSession ?? fakeSession()),
    route: vi.fn(async () => {}),
    routeWebSocket: vi.fn(async () => {}),
    on: (event: string, l: (arg: unknown) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), l]);
    },
    fire(event: string, arg?: unknown) {
      for (const l of handlers.get(event) ?? []) l(arg);
    },
  };
}

describe("CDP egress guard — Playwright context in a launched browser", () => {
  it("enables Fetch on the browser target for every URL at the request stage", async () => {
    const session = fakeSession();
    const context = playwrightContext(playwrightBrowser(session));
    expect(await installEgressRouteGuard(context, { allowPrivate: false, resolver })).toBe(true);
    expect(egressGuardMechanism(context)).toBe("cdp-browser");
    expect(hasEgressRouteGuard(context)).toBe(false);
    expect(session.sent[0]).toEqual({ method: "Fetch.enable", params: { patterns: [{ urlPattern: "*", requestStage: "Request" }] } });
    // One mechanism per context: no Playwright route; WebSockets via routeWebSocket.
    expect(context.route).not.toHaveBeenCalled();
    expect(context.routeWebSocket).toHaveBeenCalledTimes(1);
  });

  it("continues allowed requests and fails each refused hop before it is sent", async () => {
    const session = fakeSession();
    const blocked: string[] = [];
    const context = playwrightContext(playwrightBrowser(session));
    await installEgressRouteGuard(context, { allowPrivate: false, resolver, onBlocked: (u) => blocked.push(u) });
    paused(session, "1", "https://public.example/a");
    // The redirect hops arrive as separate pauses of the same chain.
    paused(session, "2", "https://public.example/b");
    paused(session, "3", "http://169.254.169.254/latest/meta-data/");
    paused(session, "4", "http://internal.example/admin");
    paused(session, "5", "data:text/plain,hi");
    await flush();
    const byId = decisions(session).sort((x, y) => String(x.params?.requestId).localeCompare(String(y.params?.requestId)));
    expect(byId).toEqual([
      { method: "Fetch.continueRequest", params: { requestId: "1" } },
      { method: "Fetch.continueRequest", params: { requestId: "2" } },
      { method: "Fetch.failRequest", params: { requestId: "3", errorReason: "BlockedByClient" } },
      { method: "Fetch.failRequest", params: { requestId: "4", errorReason: "BlockedByClient" } },
      { method: "Fetch.continueRequest", params: { requestId: "5" } },
    ]);
    expect(blocked.sort()).toEqual(["http://169.254.169.254/latest/meta-data/", "http://internal.example/admin"]);
  });

  it("rewrites headers of allowed requests when asked", async () => {
    const session = fakeSession();
    const context = playwrightContext(playwrightBrowser(session));
    await installEgressRouteGuard(context, {
      allowPrivate: false,
      resolver,
      requestHeaders: (headers) => (headers["sec-ch-ua"] ? { ...headers, "sec-ch-ua": "fixed" } : null),
    });
    paused(session, "1", "https://public.example/", { "sec-ch-ua": "raw", Accept: "*/*" });
    paused(session, "2", "https://public.example/x", { Accept: "*/*" });
    await flush();
    expect(decisions(session)).toEqual([
      {
        method: "Fetch.continueRequest",
        params: { requestId: "1", headers: [{ name: "sec-ch-ua", value: "fixed" }, { name: "Accept", value: "*/*" }] },
      },
      { method: "Fetch.continueRequest", params: { requestId: "2" } },
    ]);
  });

  it("shares one session per browser, applies the union of policies, and disables when the last context closes", async () => {
    const session = fakeSession();
    const browser = playwrightBrowser(session);
    const a = playwrightContext(browser);
    const b = playwrightContext(browser);
    await installEgressRouteGuard(a, { allowPrivate: false, resolver });
    await installEgressRouteGuard(b, { allowPrivate: false, resolver, schemes: ["https:"] });
    expect(browser.newBrowserCDPSession).toHaveBeenCalledTimes(1);
    expect(session.sent.filter((s) => s.method === "Fetch.enable")).toHaveLength(1);
    paused(session, "1", "http://public.example/"); // b refuses plain http
    await flush();
    expect(decisions(session)).toEqual([{ method: "Fetch.failRequest", params: { requestId: "1", errorReason: "BlockedByClient" } }]);
    a.fire("close");
    await flush();
    expect(session.sent.some((s) => s.method === "Fetch.disable")).toBe(false);
    b.fire("close");
    await flush();
    expect(session.sent.at(-1)).toEqual({ method: "Fetch.disable" });
  });

  it("never intercepts a person's browser target: a whole context stays on route, per-page on request", async () => {
    const browserSession = fakeSession();
    const browser = playwrightBrowser(browserSession);
    markExternalBrowser(browser);
    const auto = playwrightContext(browser);
    await installEgressRouteGuard(auto, { allowPrivate: false, resolver });
    expect(egressGuardMechanism(auto)).toBe("route");
    expect(browser.newBrowserCDPSession).not.toHaveBeenCalled();

    const pageSession = fakeSession();
    const perPage = playwrightContext(browser, pageSession);
    await installEgressRouteGuard(perPage, { allowPrivate: false, resolver, scope: "page" });
    expect(egressGuardMechanism(perPage)).toBe("cdp-page");
    // A page opened later is adopted with its own session.
    perPage.fire("page", { mainFrame: () => ({}), on: () => {} });
    await flush();
    expect(perPage.newCDPSession).toHaveBeenCalledTimes(1);
    expect(pageSession.sent[0]?.method).toBe("Fetch.enable");
    expect(browser.newBrowserCDPSession).not.toHaveBeenCalled();
  });

  it("keeps a context with no Browser handle and no DevTools endpoint on route", async () => {
    const context = playwrightContext(null);
    await installEgressRouteGuard(context, { allowPrivate: false, resolver });
    expect(egressGuardMechanism(context)).toBe("route");
  });
});

describe("CDP egress guard — Playwright page scope (CDP attach)", () => {
  it("opens a session for just that page", async () => {
    const pageSession = fakeSession();
    const browserSession = fakeSession();
    const context = playwrightContext(playwrightBrowser(browserSession), pageSession);
    const page = { context: () => context, mainFrame: () => ({}), on: vi.fn(), routeWebSocket: vi.fn(async () => {}) };
    await installEgressRouteGuard(page, { allowPrivate: false, resolver, scope: "page" });
    expect(egressGuardMechanism(page)).toBe("cdp-page");
    expect(context.newCDPSession).toHaveBeenCalledWith(page);
    expect(browserSession.sent).toEqual([]);
    paused(pageSession, "9", "http://127.0.0.1:9222/json");
    await flush();
    expect(decisions(pageSession)).toEqual([{ method: "Fetch.failRequest", params: { requestId: "9", errorReason: "BlockedByClient" } }]);
  });
});

describe("CDP egress guard — Puppeteer", () => {
  const puppeteerPage = (browser: object, pageSession: FakeSession) => ({
    createCDPSession: vi.fn(async () => pageSession),
    browser: () => browser,
    on: vi.fn(),
    setRequestInterception: vi.fn(async () => {}),
  });

  it("uses the browser target of a launched browser and leaves page interception alone", async () => {
    const browserSession = fakeSession();
    const browser = { process: () => ({ pid: 1 }), target: () => ({ createCDPSession: async () => browserSession }) };
    const page = puppeteerPage(browser, fakeSession());
    await installEgressRouteGuard(page, { allowPrivate: false, resolver });
    expect(egressGuardMechanism(page)).toBe("cdp-browser");
    expect(page.setRequestInterception).not.toHaveBeenCalled();
    expect(hasEgressRouteGuard(page)).toBe(false);
    expect(browserSession.sent[0]?.method).toBe("Fetch.enable");
  });

  it("guards only the page of a connected (not launched) browser", async () => {
    const browserSession = fakeSession();
    const pageSession = fakeSession();
    const browser = { process: () => null, target: () => ({ createCDPSession: async () => browserSession }) };
    const page = puppeteerPage(browser, pageSession);
    await installEgressRouteGuard(page, { allowPrivate: false, resolver });
    expect(egressGuardMechanism(page)).toBe("cdp-page");
    expect(browserSession.sent).toEqual([]);
    expect(pageSession.sent[0]?.method).toBe("Fetch.enable");
  });
});

describe("mechanism selection", () => {
  it("falls back to route when the target has no CDP surface", async () => {
    const context = { route: vi.fn(async () => {}), on: vi.fn() };
    await installEgressRouteGuard(context, { allowPrivate: false, resolver });
    expect(egressGuardMechanism(context)).toBe("route");
    expect(hasEgressRouteGuard(context)).toBe(true);
  });

  it("falls back to route when the CDP session cannot be opened", async () => {
    const context = playwrightContext({ newBrowserCDPSession: async () => Promise.reject(new Error("no cdp")) });
    context.newCDPSession.mockRejectedValue(new Error("no cdp"));
    await installEgressRouteGuard(context, { allowPrivate: false, resolver });
    expect(egressGuardMechanism(context)).toBe("route");
  });

  it("honours mechanism: route and HYPERCRAWL_EGRESS_GUARD=route", async () => {
    const a = playwrightContext(playwrightBrowser(fakeSession()));
    await installEgressRouteGuard(a, { allowPrivate: false, resolver, mechanism: "route" });
    expect(egressGuardMechanism(a)).toBe("route");
    vi.stubEnv("HYPERCRAWL_EGRESS_GUARD", "route");
    try {
      const b = playwrightContext(playwrightBrowser(fakeSession()));
      await installEgressRouteGuard(b, { allowPrivate: false, resolver });
      expect(egressGuardMechanism(b)).toBe("route");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("is a no-op under the private-network escape hatch", async () => {
    const context = playwrightContext(playwrightBrowser(fakeSession()));
    expect(await installEgressRouteGuard(context, { allowPrivate: true })).toBe(false);
    expect(egressGuardMechanism(context)).toBeNull();
  });
});

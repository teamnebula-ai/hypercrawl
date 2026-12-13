/**
 * Test-only: a page whose network IS a fake Instagram. `evaluate` runs the real
 * in-page function with `fetch` and `document.cookie` swapped for the fake, so
 * code under test is exercised exactly as in the browser, and every request it
 * would have sent is recorded in `calls`.
 */

import type { ActionReceipt, OrgAccount } from "@hypercrawl/registry";
import { withAccountBrowser, type AccountBrowserDeps } from "./account-browser.js";
import { handleInstagramAccounts, type OrgAccountStoreLike } from "./instagram-accounts.js";
import type { ActionDeps, ReceiptStoreLike } from "./instagram-actions.js";
import type { Browse } from "./instagram-executors.js";
import { handleRest, type RestFacadeDeps } from "./rest-facade.js";
import { currentTenant } from "./tenant-context.js";
import { configureInstagramRequestClock } from "./instagram-web.js";

export interface FakeCall { method: string; url: string; path: string; body: string | null; headers: Record<string, string> }
export type FakeRoute = (call: FakeCall) => { status: number; body?: unknown; text?: string; retryAfter?: string };

export function fakeInstagramPage(routes: Record<string, FakeRoute>, startUrl = "https://www.instagram.com/") {
  const calls: FakeCall[] = [];
  const bodyReads: string[] = [];
  const blocked: string[] = [];
  let intercepting = false;
  const mainFrame = {};
  const requestListeners = new Set<(request: unknown) => void>();
  const requestAllowed = async (url: string, method: string, navigation = false, main = false): Promise<boolean> => {
    if (!intercepting) return true;
    let allowed = false;
    const request = { url: () => url, method: () => method, isNavigationRequest: () => navigation,
      frame: () => main ? mainFrame : {}, isInterceptResolutionHandled: () => false,
      continue: async () => { allowed = true; }, abort: async () => { blocked.push(url); },
    };
    for (const handler of requestListeners) handler(request);
    return allowed;
  };
  let current = startUrl;
  const fakeFetch = async (url: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) => {
    if (!(await requestAllowed(url, init.method ?? "GET"))) throw new Error("fake page blocked an unapproved request");
    const u = new URL(url);
    const call: FakeCall = { method: init.method ?? "GET", url, path: u.pathname + u.search, body: init.body ?? null, headers: init.headers ?? {} };
    calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    const out = route ? route(call) : { status: 404, body: { status: "fail", message: "no fake route" } };
    const text = out.text ?? JSON.stringify(out.body ?? null);
    return { status: out.status, text: async () => { bodyReads.push(call.path); return text; }, headers: { get: () => out.retryAfter ?? null } };
  };
  const navigations: string[] = [];
  const listeners = new Set<(r: unknown) => void>();
  /** Visible elements per selector, for in-page DOM code; clicking one runs `onClick`. */
  const elements: Record<string, Array<{ text?: string; onClick: () => void }>> = {};
  /** Push an Instagram GraphQL response to the page's `response` listeners. */
  const emit = (json: unknown, status = 200) => {
    const res = { url: () => "https://www.instagram.com/graphql/query", status: () => status,
      request: () => ({ method: () => "POST", isNavigationRequest: () => false, frame: () => mainFrame }), text: async () => JSON.stringify(json) };
    for (const fn of listeners) fn(res);
  };
  const hooks: { onGoto?: (url: string) => void; html?: string; navigationStatus?: number; navigationRetryAfter?: string; subresources?: string[] } = {};
  let now = 1_000;
  const sleeps: number[] = [];
  const scripts: boolean[] = [];
  /** Text typed with page.type, in order. */
  const typed: string[] = [];
  const document = {
    cookie: "csrftoken=csrf-1; ds_user_id=77",
    querySelectorAll: (sel: string) => (elements[sel] ?? []).map((e) => ({
      textContent: e.text ?? "", getBoundingClientRect: () => ({ width: 10, height: 10 }),
      closest() { return this; }, click: e.onClick,
    })),
  };
  const page = {
    url: () => current,
    content: async () => hooks.html ?? "<main>feed</main>",
    goto: async (url: string, _opts?: unknown) => {
      if (!(await requestAllowed(url, "GET", true, true))) throw new Error("fake page blocked navigation");
      navigations.push(url); current = url;
      const response = { url: () => url, status: () => hooks.navigationStatus ?? 200,
        headers: () => ({ "retry-after": hooks.navigationRetryAfter ?? "" }),
        request: () => ({ method: () => "GET", isNavigationRequest: () => true, frame: () => mainFrame }),
      };
      for (const fn of listeners) fn(response);
      hooks.onGoto?.(url);
      for (const resource of hooks.subresources ?? []) await requestAllowed(new URL(resource, url).href, "GET", resource.includes("iframe"), false);
      return response;
    },
    setJavaScriptEnabled: async (enabled: boolean) => { scripts.push(enabled); },
    setRequestInterception: async (enabled: boolean) => { intercepting = enabled; },
    mainFrame: () => mainFrame,
    type: async (selector: string, text: string) => {
      if ((elements[selector] ?? []).length !== 1) throw new Error(`no single element for ${selector}`);
      typed.push(text);
    },
    on: (event: "response" | "request", fn: (r: unknown) => void) => { (event === "request" ? requestListeners : listeners).add(fn); },
    off: (event: "response" | "request", fn: (r: unknown) => void) => { (event === "request" ? requestListeners : listeners).delete(fn); },
    evaluate: async <A, R>(fn: (arg: A) => Promise<R>, arg: A): Promise<R> => {
      const g = globalThis as Record<string, unknown>;
      const saved = { fetch: g.fetch, document: g.document };
      g.fetch = fakeFetch;
      g.document = document;
      try {
        return await fn(arg);
      } finally {
        g.fetch = saved.fetch;
        g.document = saved.document;
      }
    },
  };
  configureInstagramRequestClock(page, { now: () => now, sleep: async (ms) => { sleeps.push(ms); now += ms; } });
  return { page, calls, navigations, emit, elements, hooks, typed, sleeps, scripts, blocked, bodyReads };
}

/**
 * The account-browser seams over one in-memory account in tenant "A", org
 * "org-a", opening `page`. Health writes land on the account, so a test can
 * read what withAccountBrowser recorded through the same store the routes use.
 */
export const FAKE_ACCOUNT_ID = "00000000-0000-4000-8000-0000000000aa";

export function fakeAccount(page: unknown) {
  let row: OrgAccount = {
    id: FAKE_ACCOUNT_ID, platform: "instagram", label: "hs:org-a:dm-1", externalOrgId: "org-a",
    health: "healthy", proxyUrl: "http://u-s1:pw@proxy.test:1", platformUserId: "77",
  };
  const get = async (tenantId: string, id: string) => (tenantId === "A" && id === FAKE_ACCOUNT_ID ? row : null);
  const browser: AccountBrowserDeps = {
    store: {
      get,
      getSession: async () => ({ cookies: [{ name: "sessionid", value: "s" }, { name: "ds_user_id", value: "77" }], origins: [] }),
      markVerified: async (_t, _id, v) => {
        row = v.ok ? { ...row, health: "healthy" } : { ...row, health: "cooling", cooldownUntil: v.now + v.cooldownMs };
      },
      markLoginRequired: async () => { row = { ...row, health: "unverified" }; },
      refreshSession: async () => 1,
    },
    lock: async (_key, fn) => ({ busy: false, value: await fn() }),
    open: async () => ({ page, close: async () => {} }),
  };
  const store: OrgAccountStoreLike = { enroll: async () => row, remove: async () => 0, listPins: async () => [], get };
  return { browser, store, row: () => row };
}

/** In-memory receipts with the store's semantics (reserve once, finish, release pending). */
export function fakeReceipts(): ReceiptStoreLike & { rows: Map<string, ActionReceipt> } {
  const rows = new Map<string, ActionReceipt>();
  return {
    rows,
    get: async (t, k) => rows.get(`${t}:${k}`) ?? null,
    reserve: async (i) => {
      if (rows.has(`${i.tenantId}:${i.key}`)) return false;
      rows.set(`${i.tenantId}:${i.key}`, { ...i, idempotencyKey: i.key, status: "pending", response: null } as unknown as ActionReceipt);
      return true;
    },
    finish: async (t, k, out) => { Object.assign(rows.get(`${t}:${k}`)!, out); },
    release: async (t, k) => (rows.get(`${t}:${k}`)?.status === "pending" && rows.delete(`${t}:${k}`) ? 1 : 0),
    countSince: async (t) => [...rows.keys()].filter((k) => k.startsWith(`${t}:`)).length,
  };
}

/**
 * The whole action path over a fake Instagram: the façade, the route,
 * handleAction with in-memory receipts, the executors under test, and the real
 * withAccountBrowser. `act` posts one action as tenant A / org-a by default.
 */
export function actionHarness(routes: Record<string, FakeRoute>, executors: (browse: Browse) => ActionDeps["executors"]) {
  const ig = fakeInstagramPage(routes);
  const acct = fakeAccount(ig.page);
  const receipts = fakeReceipts();
  const browse: Browse = (t, id, op, classify) => withAccountBrowser(acct.browser, t, id, op, classify);
  const deps: RestFacadeDeps = {
    resolveTenant: async (key) => (key === "hc_A" ? { tenantId: "A" } : key === "hc_B" ? { tenantId: "B" } : null),
    crawl: async () => ({}), search: async () => ({}), acquire: async () => ({}), openApiSpec: {},
    instagramDiscover: async () => ({ profile: {}, candidates: [], authenticated: false }),
    instagramAccounts: (req) => handleInstagramAccounts(req, {
      store: acct.store, env: { HYPERCRAWL_INSTAGRAM_ACTIONS: "1" }, tenantId: () => currentTenant() ?? "local",
      actions: { receipts, executors: executors(browse) },
    }),
  };
  const act = (body: unknown, key = "k1", apiKey = "hc_A", org = "org-a") => handleRest({
    method: "POST", path: `/v1/instagram/accounts/${FAKE_ACCOUNT_ID}/actions`, body,
    headers: { authorization: `Bearer ${apiKey}`, "x-hyperscale-org": org, "idempotency-key": key },
  }, deps);
  return { ig, acct, receipts, act };
}

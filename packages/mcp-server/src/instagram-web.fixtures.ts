/**
 * Test-only: a page whose network IS a fake Instagram. `evaluate` runs the real
 * in-page function with `fetch` and `document.cookie` swapped for the fake, so
 * code under test is exercised exactly as in the browser, and every request it
 * would have sent is recorded in `calls`.
 */

import type { OrgAccount } from "@hypercrawl/registry";
import type { AccountBrowserDeps } from "./account-browser.js";
import type { OrgAccountStoreLike } from "./instagram-accounts.js";

export interface FakeCall { method: string; url: string; path: string; body: string | null; headers: Record<string, string> }
export type FakeRoute = (call: FakeCall) => { status: number; body?: unknown; text?: string };

export function fakeInstagramPage(routes: Record<string, FakeRoute>, startUrl = "https://www.instagram.com/") {
  const calls: FakeCall[] = [];
  let current = startUrl;
  const fakeFetch = async (url: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) => {
    const u = new URL(url);
    const call: FakeCall = { method: init.method ?? "GET", url, path: u.pathname + u.search, body: init.body ?? null, headers: init.headers ?? {} };
    calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    const out = route ? route(call) : { status: 404, body: { status: "fail", message: "no fake route" } };
    const text = out.text ?? JSON.stringify(out.body ?? null);
    return { status: out.status, text: async () => text };
  };
  const navigations: string[] = [];
  const page = {
    url: () => current,
    content: async () => "<main>feed</main>",
    goto: async (url: string, _opts?: unknown) => { navigations.push(url); current = url; },
    evaluate: async <A, R>(fn: (arg: A) => Promise<R>, arg: A): Promise<R> => {
      const g = globalThis as Record<string, unknown>;
      const saved = { fetch: g.fetch, document: g.document };
      g.fetch = fakeFetch;
      g.document = { cookie: "csrftoken=csrf-1; ds_user_id=77" };
      try {
        return await fn(arg);
      } finally {
        g.fetch = saved.fetch;
        g.document = saved.document;
      }
    },
  };
  return { page, calls, navigations };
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

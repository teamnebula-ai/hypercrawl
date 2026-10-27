/**
 * POST /v1/instagram/accounts/:id/replies: which of the given people have written to the
 * org's account in a one-to-one DM thread. HyperScale reads it before a campaign
 * follow-up. Instagram is a fake network; the real route, parser and withAccountBrowser run.
 */
import { describe, expect, it } from "vitest";
import { handleRest, type RestFacadeDeps } from "./rest-facade.js";
import { handleInstagramAccounts } from "./instagram-accounts.js";
import { withAccountBrowser } from "./account-browser.js";
import { currentTenant } from "./tenant-context.js";
import { FAKE_ACCOUNT_ID, fakeAccount, fakeInstagramPage, type FakeRoute } from "./instagram-web.fixtures.js";

const INBOX = "GET /api/v1/direct_v2/inbox/?limit=20";
const VIEWER = "77";
// Instagram item timestamps are microseconds since the epoch, as strings.
const at = (iso: string) => String(Date.parse(iso) * 1000);
const thread = (pk: string, items: Array<{ user_id: string; timestamp: string }>, isGroup = false) => ({
  thread_id: `t${pk}`, is_group: isGroup, users: [{ pk }], items,
});
const inbox = (threads: unknown[]): FakeRoute => () => ({ status: 200, body: {
  status: "ok", viewer: { pk: VIEWER }, inbox: { threads },
} });

function setup(route: FakeRoute) {
  const ig = fakeInstagramPage({ [INBOX]: route });
  const acct = fakeAccount(ig.page);
  const deps: RestFacadeDeps = {
    resolveTenant: async (key) => (key === "hc_A" ? { tenantId: "A" } : key === "hc_B" ? { tenantId: "B" } : null),
    crawl: async () => ({}), search: async () => ({}), acquire: async () => ({}), openApiSpec: {},
    instagramDiscover: async () => ({ profile: {}, candidates: [], authenticated: false }),
    instagramAccounts: (req) => handleInstagramAccounts(req, {
      store: acct.store, env: { HYPERCRAWL_INSTAGRAM_ACTIONS: "1" }, tenantId: () => currentTenant() ?? "local",
      browse: (t, id, op, classify) => withAccountBrowser(acct.browser, t, id, op, classify),
    }),
  };
  return { deps, ig };
}

const read = (d: RestFacadeDeps, body: unknown, key = "hc_A", org = "org-a") => handleRest({
  method: "POST", path: `/v1/instagram/accounts/${FAKE_ACCOUNT_ID}/replies`, body,
  headers: { authorization: `Bearer ${key}`, "x-hyperscale-org": org },
}, d);

describe("DM replies", () => {
  it("names only the asked-for people who wrote in their one-to-one thread, with the latest time", async () => {
    const { deps, ig } = setup(inbox([
      thread("11", [
        { user_id: "11", timestamp: at("2026-10-28T10:00:00Z") },
        { user_id: VIEWER, timestamp: at("2026-10-27T09:00:00Z") },
        { user_id: "11", timestamp: at("2026-10-27T12:00:00Z") },
      ]),
      thread("22", [{ user_id: VIEWER, timestamp: at("2026-10-27T09:00:00Z") }]), // no answer yet
      thread("33", [{ user_id: "33", timestamp: at("2026-10-27T09:00:00Z") }]), // not asked about
      thread("44", [{ user_id: "44", timestamp: at("2026-10-27T09:00:00Z") }], true), // a group
    ]));
    const res = await read(deps, { igUserIds: ["11", "22", "44", "11"] });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      ok: true,
      replies: [{ igUserId: "11", lastInboundAt: "2026-10-28T10:00:00.000Z" }],
      account: { health: "healthy", cooldownUntil: null },
    });
    expect(ig.calls.map((c) => `${c.method} ${c.path}`)).toEqual([INBOX]);
  });

  it("an inbox it cannot read is UNREADABLE, never 'no replies'", async () => {
    const { deps } = setup(() => ({ status: 200, body: { status: "ok", viewer: { pk: VIEWER } } }));
    expect(await read(deps, { igUserIds: ["11"] })).toMatchObject({ status: 200, json: { ok: false, code: "UNREADABLE" } });
  });

  it("checks the body before opening a browser, and another org cannot read the account", async () => {
    const { deps, ig } = setup(inbox([]));
    expect((await read(deps, {})).status).toBe(400);
    expect((await read(deps, { igUserIds: ["x1"] })).status).toBe(400);
    expect((await read(deps, { igUserIds: Array.from({ length: 21 }, (_, i) => String(i + 1)) })).status).toBe(400);
    expect((await read(deps, { igUserIds: ["11"] }, "hc_A", "org-b")).status).toBe(404);
    expect(ig.calls).toEqual([]);
  });
});

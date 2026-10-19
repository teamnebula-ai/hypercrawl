/**
 * The exit is encrypted at rest (registry/account-proxy-secret.ts). The two
 * places that need it in the clear still get it from the real Postgres store:
 * POST /v1/instagram/accounts/:id/proxy and withAccountBrowser.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { AccountStore, OrgAccountStore } from "@hypercrawl/registry";
import { startRegistryTestDb, stopRegistryTestDb, hasContainerRuntime, type RegistryTestEnv } from "@hypercrawl/registry/test-helpers";
import { handleRest, type RestFacadeDeps } from "./rest-facade.js";
import { handleInstagramAccounts } from "./instagram-accounts.js";
import { withAccountBrowser } from "./account-browser.js";
import { currentTenant } from "./tenant-context.js";

const RUN = hasContainerRuntime();
const EXIT = "http://u-sess-1:s3cr3t%2Fpw@proxy.test:12321";
const ENV = { HYPERCRAWL_INSTAGRAM_ACTIONS: "1", HYPERCRAWL_PROXY: EXIT };
let env: RegistryTestEnv;
let store: OrgAccountStore;

function deps(): RestFacadeDeps {
  const pins = new AccountStore(env.db);
  return {
    resolveTenant: async (key) => (key === "hc_exit" ? { tenantId: "A", permissions: ["instagram_proxy_read"] }
      : key === "hc_exit_B" ? { tenantId: "B", permissions: ["instagram_proxy_read"] } : null),
    crawl: async () => ({}), search: async () => ({}), acquire: async () => ({}),
    instagramDiscover: async () => ({ profile: {}, candidates: [], authenticated: false }),
    openApiSpec: {},
    instagramAccounts: (req) => handleInstagramAccounts(req, {
      store: { enroll: (i) => store.enroll(i), get: (t, id) => store.get(t, id), remove: (t, id) => store.remove(t, id), listPins: (t) => pins.listAllMeta(t) },
      env: ENV, tenantId: () => currentTenant() ?? "local",
    }),
  };
}
const proxy = (id: string, key: string) =>
  handleRest({ method: "POST", path: `/v1/instagram/accounts/${id}/proxy`, headers: { authorization: `Bearer ${key}`, "x-hyperscale-org": "org-a" }, body: undefined }, deps());

describe.skipIf(!RUN)("encrypted exits through the real store", () => {
  beforeAll(async () => {
    process.env.SESSION_ENC_KEY ??= Buffer.alloc(32, 7).toString("base64");
    env = await startRegistryTestDb(["A", "B"]);
    store = new OrgAccountStore(env.db);
  }, 180_000);
  afterAll(async () => stopRegistryTestDb(env));

  it("the /proxy route returns the decrypted exit to its own tenant only", async () => {
    const a = await store.enroll({ tenantId: "A", platform: "instagram", label: "hs:org-a:dm-1", externalOrgId: "org-a", proxyUrl: EXIT });
    const res = await proxy(a.id, "hc_exit");
    expect(res).toEqual({ status: 200, json: { protocol: "http", host: "proxy.test", port: 12321, username: "u-sess-1", password: "s3cr3t/pw" } });
    expect((await proxy(a.id, "hc_exit_B")).status).toBe(404);
  });

  it("withAccountBrowser opens the session through the decrypted exit", async () => {
    const a = await store.enroll({ tenantId: "A", platform: "instagram", label: "hs:org-a:dm-2", externalOrgId: "org-a", proxyUrl: EXIT });
    await store.saveSession("A", a.id, { cookies: [{ name: "sessionid", value: "s" }], origins: [] } as never);
    const page = { url: () => "https://www.instagram.com/", content: async () => "<main>feed</main>" };
    const open = vi.fn(async () => ({ page, close: async () => {}, cookies: async () => [] as never }));
    const out = await withAccountBrowser({ store, lock: (k, fn) => store.withLock(k, fn), open }, "A", a.id, async () => "read", () => "ok");
    expect(out).toEqual({ ok: true, value: "read" });
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ proxy: EXIT }));
  });
});

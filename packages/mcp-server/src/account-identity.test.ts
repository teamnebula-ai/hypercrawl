/**
 * Every account path opens its browser with the account's own seeded identity
 * (core accountBrowserIdentity: seed tenant:platform:label, timezone/locale from the
 * exit geo), not the one host-wide default. The browser itself is faked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { accountBrowserIdentity, withDrivablePage, type BrowserIdentity } from "@hypercrawl/core";
import { buildAccountBrowserCapture } from "./account-capture.js";
import { openPinnedAccountBrowser, withAccountBrowser, type AccountBrowserDeps } from "./account-browser.js";
import { GuidedLoginStore, openLoginBrowser, type OpenedBrowser } from "./guided-login.js";
import { SiteProfiles, launchProfileBrowser, type LaunchInput } from "./site-profiles.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("@hypercrawl/core", async (original) => ({
  ...(await original<typeof import("@hypercrawl/core")>()),
  withDrivablePage: vi.fn(),
}));

const fakePage = () => ({
  on: () => {}, goto: async () => ({ status: () => 200 }), content: async () => "<html></html>",
  url: () => "https://www.instagram.com/", mouse: { wheel: async () => {} },
  context: () => ({ addCookies: async () => {}, clearCookies: async () => {}, cookies: async () => [] }),
});

beforeEach(() => {
  vi.mocked(withDrivablePage).mockReset();
  vi.mocked(withDrivablePage).mockResolvedValue({ page: fakePage(), close: async () => {} } as never);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubEnv("HYPERCRAWL_PROXY_HOME_GEO", "");
});

const identityArg = (i = 0): BrowserIdentity | undefined =>
  (vi.mocked(withDrivablePage).mock.calls[i]?.[0] as { identity?: BrowserIdentity } | undefined)?.identity;

describe("pool account captures", () => {
  it("open with the account's identity, geo from the operator's home", async () => {
    const account = { id: "acct-1", platform: "x", label: "one", health: "healthy", banCount: 0, proxyUrl: "http://u:p@exit.test:1" };
    const opts = {
      env: { HYPERCRAWL_PROXY_HOME_GEO: "de//berlin" }, tenantId: "t1", now: () => 1_000_000,
      store: { listMeta: async () => [account], getState: async () => ({ cookies: [] }), markHealth: async () => {} },
    } as never;
    // The page fails fast (proxy refused) so the capture returns at once; only the open matters.
    const page = { ...fakePage(), goto: async () => { throw new Error("net::ERR_TUNNEL_CONNECTION_FAILED at https://x.com/ada"); } };
    vi.mocked(withDrivablePage).mockResolvedValue({ page, close: async () => {} } as never);
    await buildAccountBrowserCapture(opts)("https://x.com/ada", "UserTweets");
    const id = identityArg();
    expect(id?.id).toBe("t1:x:one");
    expect(id?.timezoneId).toBe("Europe/Berlin");
    expect(id).toEqual(accountBrowserIdentity({ tenantId: "t1", platform: "x", label: "one", env: { HYPERCRAWL_PROXY_HOME_GEO: "de//berlin" } }));
  });
});

describe("pinned Instagram accounts", () => {
  it("pass the account's identity, geo from the stored proxy_geo, to the opener", async () => {
    const account = { id: "acc-1", platform: "instagram", label: "hs:org-a:dm-1", externalOrgId: "org-a", health: "healthy", proxyUrl: "http://u:p@exit.test:1", proxyGeo: { country: "us", region: "wa" } };
    const open = vi.fn(async () => ({ page: fakePage(), close: async () => {} }));
    const deps: AccountBrowserDeps = {
      store: {
        get: async () => account as never,
        getSession: async () => ({ cookies: [{ name: "sessionid", value: "s" }, { name: "ds_user_id", value: "7" }], origins: [] }) as never,
        markVerified: async () => {}, markLoginRequired: async () => {}, refreshSession: async () => 1,
      },
      lock: async (_k, fn) => ({ busy: false, value: await fn() }),
      open, now: () => 1_000, env: {},
    };
    await withAccountBrowser(deps, "A", "acc-1", async () => "read", () => "ok");
    const passed = (open.mock.calls[0] as unknown as [{ identity?: BrowserIdentity }])[0].identity;
    expect(passed?.id).toBe("A:instagram:hs:org-a:dm-1");
    expect(passed?.timezoneId).toBe("America/Los_Angeles");
  });

  it("the production opener hands that identity to the browser", async () => {
    const identity = accountBrowserIdentity({ tenantId: "A", platform: "instagram", label: "l", geo: { country: "fr" }, env: {} });
    await openPinnedAccountBrowser({ proxy: "http://u:p@exit.test:1", storageState: { cookies: [], origins: [] }, identity });
    expect(identityArg()).toBe(identity);
    expect(vi.mocked(withDrivablePage).mock.calls[0]![0]).toMatchObject({ proxy: "http://u:p@exit.test:1", backend: "puppeteer", headless: true });
  });
});

describe("guided login", () => {
  it("mints the session in the browser identity the account will later read with", async () => {
    const browser: OpenedBrowser = { page: { goto: vi.fn(async () => {}) } as never, cookies: async () => [], close: async () => {} };
    const open = vi.fn(async (_proxy: string | undefined, _identity?: BrowserIdentity) => browser);
    const store = new GuidedLoginStore({
      open, save: async () => {}, resolveProxy: () => "http://u:p@exit.test:1", token: () => "t".repeat(43), pollMs: 60_000,
      env: { HYPERCRAWL_PROXY_HOME_GEO: "gb" },
    });
    await store.start({ platform: "x", label: "reader-1", tenantId: "A" });
    await store.closeAll();
    const identity = open.mock.calls[0]![1];
    expect(identity).toEqual(accountBrowserIdentity({ tenantId: "A", platform: "x", label: "reader-1", env: { HYPERCRAWL_PROXY_HOME_GEO: "gb" } }));
    expect(identity?.timezoneId).toBe("Europe/London");
  });

  it("an org account's login uses its stored exit geo", async () => {
    const browser: OpenedBrowser = { page: { goto: vi.fn(async () => {}) } as never, cookies: async () => [], close: async () => {} };
    const open = vi.fn(async (_proxy: string | undefined, _identity?: BrowserIdentity) => browser);
    const accountGeo = vi.fn(async () => ({ country: "de" }));
    const store = new GuidedLoginStore({
      open, save: async () => {}, resolveProxy: () => "http://u:p@exit.test:1", token: () => "u".repeat(43), pollMs: 60_000,
      env: { HYPERCRAWL_PROXY_HOME_GEO: "gb" }, accountGeo,
    });
    await store.start({ platform: "instagram", label: "hs:org-a:dm-1", tenantId: "A", accountId: "acc-1" });
    await store.closeAll();
    expect(accountGeo).toHaveBeenCalledWith("A", "acc-1");
    expect(open.mock.calls[0]![1]?.timezoneId).toBe("Europe/Berlin");
  });

  it("the production login browser hands the identity to the browser", async () => {
    const identity = accountBrowserIdentity({ tenantId: "A", platform: "x", label: "l", env: {} });
    await openLoginBrowser("http://u:p@exit.test:1", identity);
    expect(identityArg()).toBe(identity);
  });
});

describe("site profiles (LinkedIn server profile and per-site logins)", () => {
  it("launch each profile with its own identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "hc-site-identity-"));
    const launches: LaunchInput[] = [];
    const sites = new SiteProfiles({
      root, resolveExit: () => "http://u:p@exit.test:1",
      launch: async (input) => { launches.push(input); return { page: {} as never, cookies: async () => [], close: async () => {} }; },
    });
    const a = await sites.open({ tenantId: "A", domain: "example.com", account: "one" }, { mode: "login", headless: true, wait: true });
    await a.close();
    const b = await sites.open({ tenantId: "A", domain: "example.com", account: "two" }, { mode: "login", headless: true, wait: true });
    await b.close();
    expect(launches[0]!.identity?.id).toBe("A:example.com:one");
    expect(launches[1]!.identity?.id).toBe("A:example.com:two");
  });

  it("the production profile launcher hands the identity to the browser", async () => {
    const identity = accountBrowserIdentity({ tenantId: "A", platform: "linkedin.com", label: "vm", env: {} });
    await launchProfileBrowser({ userDataDir: "/tmp/hc-none", proxyUrl: "http://u:p@exit.test:1", headless: true, identity });
    expect(identityArg()).toBe(identity);
  });
});

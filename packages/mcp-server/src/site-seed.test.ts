import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Cookie } from "@hypercrawl/bridge";
import type { OpenedBrowser } from "./guided-login.js";
import { SiteProfiles, type LaunchInput } from "./site-profiles.js";
import { buildSiteSessionSeeder, looksLikeLoginPage, parseSiteSeedExtras } from "./site-seed.js";
import { handleRest, type RestFacadeDeps } from "./rest-facade.js";
import { currentTenant } from "./tenant-context.js";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const x = (id: string): Cookie[] => [
  { name: "auth_token", value: `tok-${id}`, domain: ".x.com", path: "/", secure: true },
  { name: "twid", value: `u%3D${id}`, domain: ".x.com", path: "/" },
];
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true }))); });

/**
 * A fake persistent browser per profile directory: cookies and localStorage
 * stay with the directory across launches. The site root is signed in when the
 * jar holds any cookie and `accept` says so; otherwise it lands on /login.
 */
async function harness(opts: { accept?: boolean; exits?: Record<string, string> } = {}) {
  const root = await mkdtemp(join(tmpdir(), "hc-site-seed-"));
  roots.push(root);
  const jars = new Map<string, Cookie[]>();
  const stores = new Map<string, Map<string, string>>();
  const launches: LaunchInput[] = [];
  const exits = opts.exits ?? { A: "http://exit-a:1", B: "http://exit-b:1" };
  const launch = vi.fn(async (input: LaunchInput): Promise<OpenedBrowser> => {
    launches.push(input);
    const jar = jars.get(input.userDataDir) ?? [];
    jars.set(input.userDataDir, jar);
    const store = stores.get(input.userDataDir) ?? new Map<string, string>();
    stores.set(input.userDataDir, store);
    let at = "about:blank";
    const page = {
      goto: vi.fn(async (url: string) => { at = (opts.accept ?? true) && jar.length ? url : `${new URL(url).origin}/login`; }),
      url: () => at,
      evaluate: vi.fn(async (fn: (a: unknown) => void, arg: unknown) => {
        const g = globalThis as unknown as { localStorage?: unknown };
        const prev = g.localStorage;
        g.localStorage = { setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) };
        try { fn(arg); } finally { g.localStorage = prev; }
      }),
    };
    return {
      page: page as unknown as OpenedBrowser["page"], cookies: async () => [...jar], close: vi.fn(async () => {}),
      addCookies: vi.fn(async (cs: Cookie[]) => { jar.push(...cs); }),
      removeCookies: vi.fn(async (cs: Array<Pick<Cookie, "name" | "domain" | "path">>) => {
        for (const c of cs) { const i = jar.findIndex((j) => j.name === c.name && j.domain === c.domain); if (i >= 0) jar.splice(i, 1); }
      }),
    };
  });
  const profiles = new SiteProfiles({
    root, launch,
    resolveExit: (key) => { const e = exits[key.tenantId]; if (!e) throw new Error("no residential proxy is configured"); return e; },
  });
  const seeder = buildSiteSessionSeeder(profiles, () => currentTenant() ?? "local");
  const saved: Array<{ domain: string; account?: string }> = [];
  const marked: Array<[string, string]> = [];
  const deps = {
    resolveTenant: async (k: string) => (k === "hc_A" ? { tenantId: "A" } : k === "hc_B" ? { tenantId: "B" } : null),
    siteSession: seeder,
    sessions: {
      save: vi.fn(async (domain: string, cookies: Cookie[]) => { saved.push({ domain }); return { domain, cookieCount: cookies.length, droppedOversized: [] }; }),
      list: vi.fn(async () => []), remove: vi.fn(async () => 0),
      markProfile: vi.fn(async (domain: string, account: string) => { marked.push([domain, account]); return 1; }),
    },
    crawl: vi.fn(), search: vi.fn(), acquire: vi.fn(), openApiSpec: {},
  } as unknown as RestFacadeDeps;
  const post = (key: string, body: unknown) => handleRest({ method: "POST", path: "/v1/sessions", headers: { authorization: `Bearer ${key}` }, body }, deps);
  return { root, profiles, jars, stores, launches, post, saved, marked, deps };
}

describe("POST /v1/sessions seeds a server profile for every site", () => {
  it("puts cookies, user agent and localStorage into the (tenant, x.com, account) profile, then writes and marks the sessions row", async () => {
    const h = await harness();
    const res = await h.post("hc_A", { domain: "x.com", cookies: x("42"), userAgent: UA, localStorage: [{ origin: "https://x.com", localStorage: [{ name: "k", value: "v" }] }] });
    expect(res.status).toBe(200);
    expect((res.json as { saved: { profile: unknown } }).saved.profile).toEqual({ account: "42", storedIn: "server-site-profile" });
    const dir = h.profiles.dirFor({ tenantId: "A", domain: "x.com", account: "42" });
    expect(h.jars.get(dir)!.map((c) => c.name).sort()).toEqual(["auth_token", "twid"]);
    expect(h.stores.get(dir)!.get("k")).toBe("v");
    expect(h.launches[0]).toMatchObject({ userDataDir: dir, proxyUrl: "http://exit-a:1", userAgent: UA });
    expect(h.saved).toEqual([{ domain: "x.com" }]);
    expect(h.marked).toEqual([["x.com", "42"]]);
  });

  it("can repeatedly save an existing X session and save a second account without a login cooldown", async () => {
    const h = await harness();
    for (let i = 0; i < 7; i++) {
      const res = await h.post("hc_A", { domain: "x.com", cookies: x("42") });
      expect(res.status).toBe(200);
    }
    expect((await h.post("hc_A", { domain: "x.com", cookies: x("43") })).status).toBe(200);
    expect(h.marked).toContainEqual(["x.com", "43"]);
  });

  it("failed profile opens do not exhaust a cookie-save login budget", async () => {
    const h = await harness({ exits: {} });
    for (let i = 0; i < 7; i++) {
      expect((await h.post("hc_A", { domain: "x.com", cookies: x("42") })).status).toBe(503);
    }
    expect(h.saved).toEqual([]);
  });

  it("keys each account of a site to its own profile (x, instagram, facebook, tiktok)", async () => {
    const h = await harness();
    const cases: Array<[string, Cookie[], string]> = [
      ["x.com", x("7"), "7"],
      ["instagram.com", [{ name: "sessionid", value: "s", domain: ".instagram.com", path: "/" }, { name: "ds_user_id", value: "88", domain: ".instagram.com", path: "/" }], "88"],
      ["facebook.com", [{ name: "c_user", value: "99", domain: ".facebook.com", path: "/" }, { name: "xs", value: "x", domain: ".facebook.com", path: "/" }], "99"],
      ["tiktok.com", [{ name: "sessionid", value: "t", domain: ".tiktok.com", path: "/" }, { name: "uid_tt", value: "55", domain: ".tiktok.com", path: "/" }], "55"],
    ];
    for (const [domain, cookies, account] of cases) {
      expect((await h.post("hc_A", { domain, cookies })).status).toBe(200);
      expect(h.jars.get(h.profiles.dirFor({ tenantId: "A", domain, account }))?.length).toBe(cookies.length);
    }
    expect(h.marked.map(([, a]) => a)).toEqual(["7", "88", "99", "55"]);
    expect(new Set(h.launches.map((l) => l.userDataDir)).size).toBe(4);
  });

  it("uses one 'default' profile for a site without an account rule", async () => {
    const h = await harness();
    await h.post("hc_A", { domain: "example.com", cookies: [{ name: "sid", value: "1", domain: ".example.com", path: "/" }] });
    expect(h.jars.get(h.profiles.dirFor({ tenantId: "A", domain: "example.com", account: "default" }))).toHaveLength(1);
    expect(h.marked).toEqual([["example.com", ""]]);
  });

  it("refuses a login the site sends to its sign-in page: 422, cookies and keys taken back, no sessions row", async () => {
    const h = await harness({ accept: false });
    const res = await h.post("hc_A", { domain: "x.com", cookies: x("42"), localStorage: [{ origin: "https://x.com", localStorage: [{ name: "k", value: "v" }] }] });
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.json)).toMatch(/did not accept this login/);
    const dir = h.profiles.dirFor({ tenantId: "A", domain: "x.com", account: "42" });
    expect(h.jars.get(dir)).toEqual([]);
    expect(h.stores.get(dir)!.size).toBe(0);
    expect(h.saved).toEqual([]);
    expect(h.marked).toEqual([]);
  });

  it("tenant B cannot seed or reach tenant A's profile", async () => {
    const h = await harness();
    await h.post("hc_A", { domain: "x.com", cookies: x("42") });
    await h.post("hc_B", { domain: "x.com", cookies: x("42") });
    const a = h.profiles.dirFor({ tenantId: "A", domain: "x.com", account: "42" });
    const b = h.profiles.dirFor({ tenantId: "B", domain: "x.com", account: "42" });
    expect(a).not.toBe(b);
    expect(h.launches.map((l) => [l.userDataDir, l.proxyUrl])).toEqual([[a, "http://exit-a:1"], [b, "http://exit-b:1"]]);
    expect(h.jars.get(a)!.map((c) => c.value)).toEqual(["tok-42", "u%3D42"]);
    await expect(h.profiles.open({ tenantId: "B", domain: "x.com", account: "43" }, { mode: "read", headless: true, wait: false })).rejects.toThrow(/no x.com sign-in/);
  });

  it("answers 503 and stores nothing when the tenant has no residential exit", async () => {
    const h = await harness({ exits: {} });
    const res = await h.post("hc_A", { domain: "x.com", cookies: x("42") });
    expect(res.status).toBe(503);
    expect(h.saved).toEqual([]);
    expect(await readdir(h.root)).toEqual([]);
  });

  it("without a profile store, saves to the sessions table only, as before", async () => {
    const h = await harness();
    const deps = { ...h.deps, siteSession: undefined } as RestFacadeDeps;
    const res = await handleRest({ method: "POST", path: "/v1/sessions", headers: { authorization: "Bearer hc_A" }, body: { domain: "x.com", cookies: x("1") } }, deps);
    expect(res.status).toBe(200);
    expect(h.saved).toEqual([{ domain: "x.com" }]);
    expect(h.marked).toEqual([]);
  });
});

describe("parseSiteSeedExtras", () => {
  it("accepts the site's own https origins only", () => {
    expect(parseSiteSeedExtras("x.com", { localStorage: [{ origin: "https://evil.com", localStorage: [] }] })).toMatchObject({ ok: false });
    expect(parseSiteSeedExtras("x.com", { localStorage: [{ origin: "http://x.com", localStorage: [] }] })).toMatchObject({ ok: false });
    expect(parseSiteSeedExtras("x.com", { localStorage: [{ origin: "https://mobile.x.com", localStorage: [{ name: "a", value: "b" }] }] })).toEqual({
      ok: true, value: { localStorage: [{ origin: "https://mobile.x.com", localStorage: [{ name: "a", value: "b" }] }] },
    });
  });

  it("caps keys and bytes, and rejects a junk user agent", () => {
    const many = Array.from({ length: 201 }, (_, i) => ({ name: `k${i}`, value: "v" }));
    expect(parseSiteSeedExtras("x.com", { localStorage: [{ origin: "https://x.com", localStorage: many }] })).toMatchObject({ ok: false, error: expect.stringMatching(/too many/) });
    expect(parseSiteSeedExtras("x.com", { localStorage: [{ origin: "https://x.com", localStorage: [{ name: "a", value: "v".repeat(300_000) }] }] })).toMatchObject({ ok: false });
    expect(parseSiteSeedExtras("x.com", { userAgent: "\n" })).toMatchObject({ ok: false });
  });

  it("recognises login pages by the site rule or a common login path", () => {
    expect(looksLikeLoginPage("https://x.com/i/flow/login")).toBe(true);
    expect(looksLikeLoginPage("https://example.com/users/sign_in")).toBe(true);
    expect(looksLikeLoginPage("https://example.com/home")).toBe(false);
  });
});

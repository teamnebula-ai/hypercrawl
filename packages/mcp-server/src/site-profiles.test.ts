import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Cookie } from "@hypercrawl/bridge";
import type { OpenedBrowser } from "./guided-login.js";
import { ProfileSeedError, SiteProfiles, siteProfileRoot, type LaunchInput } from "./site-profiles.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true }))); });

const SID: Cookie = { name: "sid", value: "s", domain: ".example.com", path: "/" };
const UA = "Mozilla/5.0 (fixture) Chrome/141.0.0.0";

async function store() {
  const root = await mkdtemp(join(tmpdir(), "hc-site-profile-"));
  roots.push(root);
  const storage = new Map<string, Map<string, string>>();
  const jar: Cookie[] = [];
  const launches: LaunchInput[] = [];
  let origin = "";
  const launch = vi.fn(async (input: LaunchInput): Promise<OpenedBrowser> => {
    launches.push(input);
    const page = {
      goto: async (url: string) => { origin = new URL(url).origin; },
      evaluate: async (fn: (arg: unknown) => void, arg: unknown) => {
        const ls = storage.get(origin) ?? new Map<string, string>();
        storage.set(origin, ls);
        const g = globalThis as unknown as { localStorage?: unknown };
        const prev = g.localStorage;
        g.localStorage = { setItem: (k: string, v: string) => ls.set(k, v), removeItem: (k: string) => ls.delete(k) };
        try { fn(arg); } finally { g.localStorage = prev; }
      },
    };
    return {
      page: page as unknown as OpenedBrowser["page"], cookies: async () => [...jar], close: async () => {},
      addCookies: async (cs) => { jar.push(...cs); },
      removeCookies: async (cs) => { for (const c of cs) jar.splice(jar.findIndex((j) => j.name === c.name), 1); },
    };
  });
  const sites = new SiteProfiles({ root, launch, resolveExit: (k) => `http://u-${k.tenantId}-${k.account}:p@exit:1` });
  return { root, sites, launches, launch, jar, storage };
}

describe("generic per-site profiles", () => {
  it("keys each profile by tenant, domain and account, with hashed names under the root", async () => {
    const { sites, root } = await store();
    const dirs = [
      sites.dirFor({ tenantId: "A", domain: "example.com", account: "one" }),
      sites.dirFor({ tenantId: "B", domain: "example.com", account: "one" }),
      sites.dirFor({ tenantId: "A", domain: "other.com", account: "one" }),
      sites.dirFor({ tenantId: "A", domain: "example.com", account: "two" }),
    ];
    expect(new Set(dirs).size).toBe(4);
    for (const d of dirs) expect(d.slice(root.length + 1)).toMatch(/^site-[0-9a-f]{32}$/);
    expect(() => sites.dirFor({ tenantId: "A", domain: "", account: "one" })).toThrow(/required/);
  });

  it("seeds cookies and localStorage with the user agent, pins the exit, and reads launch with that user agent", async () => {
    const s = await store();
    const key = { tenantId: "A", domain: "example.com", account: "one" };
    await s.sites.seed(key, { cookies: [SID], userAgent: UA, localStorage: [{ origin: "https://app.example.com", localStorage: [{ name: "token", value: "t" }] }], verify: async () => undefined });
    expect(s.storage.get("https://app.example.com")!.get("token")).toBe("t");
    expect((await stat(`${s.sites.dirFor(key)}`)).mode & 0o777).toBe(0o700);
    await (await s.sites.open(key, { mode: "read", headless: true, wait: true })).close();
    expect(s.launches.map((l) => l.userAgent)).toEqual([UA, UA]);
    // Another tenant has no sign-in of its own.
    await expect(s.sites.open({ ...key, tenantId: "B" }, { mode: "read", headless: true, wait: true })).rejects.toThrow(/no example.com sign-in/);
  });

  it("takes back the cookies and localStorage keys when verify rejects", async () => {
    const s = await store();
    const key = { tenantId: "A", domain: "example.com", account: "one" };
    const seeding = s.sites.seed(key, { cookies: [SID], localStorage: [{ origin: "https://example.com", localStorage: [{ name: "token", value: "t" }] }], verify: async () => "signed out" });
    await expect(seeding).rejects.toMatchObject({ phase: "verify", message: "signed out" });
    await expect(seeding).rejects.toBeInstanceOf(ProfileSeedError);
    expect(s.jar).toEqual([]);
    expect(s.storage.get("https://example.com")!.size).toBe(0);
    await expect(stat(`${s.sites.dirFor(key)}.exit.json`)).rejects.toThrow();
  });

  it("uses HYPERCRAWL_PROFILE_DIR, falls back to the LinkedIn root, and refuses a relative path", () => {
    expect(siteProfileRoot({})).toBeUndefined();
    expect(siteProfileRoot({ HYPERCRAWL_LINKEDIN_PROFILE_DIR: "/var/li" })).toBe("/var/li");
    expect(siteProfileRoot({ HYPERCRAWL_PROFILE_DIR: "/var/p", HYPERCRAWL_LINKEDIN_PROFILE_DIR: "/var/li" })).toBe("/var/p");
    expect(() => siteProfileRoot({ HYPERCRAWL_PROFILE_DIR: "p" })).toThrow(/absolute path/);
  });
});

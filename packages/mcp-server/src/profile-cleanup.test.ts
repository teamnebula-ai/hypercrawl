import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserTempMaxAgeMs, cleanProfileStorage, createProfileCleanup, profileCleanupSettings, ProfileCleanup, type ProfileCleanupSettings } from "./profile-cleanup.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true }))); });

const DAY = 86_400_000;
const NOW = Date.parse("2026-10-15T12:00:00Z");
const KB = 1000;

/**
 * A profile directory with `login` bytes of login state (Cookies, Local
 * Storage) and `cache` bytes split over cache dirs, last used `usedDaysAgo`
 * and saved `savedDaysAgo`.
 */
async function profile(root: string, name: string, o: { login: number; cache: number; usedDaysAgo: number; savedDaysAgo: number; owner?: Record<string, string> }) {
  const dir = join(root, name);
  await mkdir(join(dir, "Default", "Local Storage"), { recursive: true });
  await writeFile(join(dir, "Default", "Cookies"), Buffer.alloc(o.login));
  if (o.cache) {
    await mkdir(join(dir, "Default", "Cache", "Cache_Data"), { recursive: true });
    await writeFile(join(dir, "Default", "Cache", "Cache_Data", "f"), Buffer.alloc(o.cache / 2));
    await mkdir(join(dir, "GrShaderCache"), { recursive: true });
    await writeFile(join(dir, "GrShaderCache", "g"), Buffer.alloc(o.cache / 2));
  }
  await writeFile(`${dir}.exit.json`, JSON.stringify({ exit: "h", owner: o.owner ?? { tenantId: "A", domain: "x.com", account: name } }));
  await writeFile(`${dir}.used`, "");
  const at = (d: number) => new Date(NOW - d * DAY);
  await utimes(`${dir}.used`, at(o.usedDaysAgo), at(o.usedDaysAgo));
  await utimes(`${dir}.exit.json`, at(o.savedDaysAgo), at(o.savedDaysAgo));
  return dir;
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "hc-profile-clean-"));
  roots.push(root);
  return root;
}

const settings = (over: Partial<ProfileCleanupSettings> = {}): ProfileCleanupSettings => ({
  budgetBytes: 100 * KB, minFreeBytes: 0, cacheCapBytes: 1_000 * KB, idleEvictDays: 30, ...over,
});
const run = (root: string, s: ProfileCleanupSettings, extra: { freeBytes?: number; locked?: string[]; log?: (m: string) => void } = {}) =>
  cleanProfileStorage({
    roots: [root], settings: s, now: () => NOW, freeBytes: async () => extra.freeBytes ?? 1e12,
    tryLock: (dir) => (extra.locked?.includes(dir) ? undefined : () => {}), log: extra.log ?? (() => {}),
  });

describe("profile storage cleanup", () => {
  it("does nothing under budget, and reports total bytes and profile count", async () => {
    const root = await setup();
    await profile(root, "a", { login: 10 * KB, cache: 10 * KB, usedDaysAgo: 1, savedDaysAgo: 1 });
    const out = await run(root, settings());
    expect(out).toMatchObject({ profileCount: 1, totalBytes: 20 * KB, cacheTrimmedBytes: 0, evicted: [], overBudget: false });
  });

  it("tier 1: deletes only caches, least recently used first, and stops once under budget; logins survive", async () => {
    const root = await setup();
    const old = await profile(root, "old", { login: 20 * KB, cache: 40 * KB, usedDaysAgo: 9, savedDaysAgo: 20 });
    const recent = await profile(root, "recent", { login: 20 * KB, cache: 40 * KB, usedDaysAgo: 1, savedDaysAgo: 20 });
    const out = await run(root, settings({ budgetBytes: 90 * KB }));
    expect(existsSync(join(old, "Default", "Cache"))).toBe(false);
    expect(existsSync(join(old, "GrShaderCache"))).toBe(false);
    expect(existsSync(join(old, "Default", "Cookies"))).toBe(true);
    expect(existsSync(join(recent, "Default", "Cache"))).toBe(true);
    expect(out).toMatchObject({ totalBytes: 80 * KB, cacheTrimmedBytes: 40 * KB, evicted: [], overBudget: false });
  });

  it("tier 2: only when caches are not enough, evicts profiles idle 30+ days, oldest first, and logs the owner", async () => {
    const root = await setup();
    const log = vi.fn();
    const oldest = await profile(root, "oldest", { login: 50 * KB, cache: 0, usedDaysAgo: 60, savedDaysAgo: 60, owner: { tenantId: "T1", domain: "x.com", account: "42" } });
    const older = await profile(root, "older", { login: 50 * KB, cache: 0, usedDaysAgo: 40, savedDaysAgo: 40 });
    const active = await profile(root, "active", { login: 50 * KB, cache: 0, usedDaysAgo: 2, savedDaysAgo: 40 });
    const out = await run(root, settings({ budgetBytes: 110 * KB }), { log });
    expect(existsSync(oldest)).toBe(false);
    expect(existsSync(`${oldest}.exit.json`)).toBe(false);
    expect(existsSync(older)).toBe(true);
    expect(existsSync(active)).toBe(true);
    expect(out.evicted).toEqual([{ tenantId: "T1", domain: "x.com", account: "42" }]);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/evicted .*tenant T1.*x\.com.*account 42.*save .*again/));
  });

  it("never evicts a locked profile or one saved in the last 7 days, and says when it is still over budget", async () => {
    const root = await setup();
    const locked = await profile(root, "locked", { login: 50 * KB, cache: 0, usedDaysAgo: 90, savedDaysAgo: 90 });
    const fresh = await profile(root, "fresh", { login: 50 * KB, cache: 0, usedDaysAgo: 90, savedDaysAgo: 3 });
    const out = await run(root, settings({ budgetBytes: 10 * KB }), { locked: [locked] });
    expect(existsSync(locked)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
    expect(out).toMatchObject({ evicted: [], overBudget: true });
  });

  it("does not trim caches of a locked (in-use) profile", async () => {
    const root = await setup();
    const busy = await profile(root, "busy", { login: 10 * KB, cache: 100 * KB, usedDaysAgo: 5, savedDaysAgo: 5 });
    await run(root, settings({ budgetBytes: 20 * KB }), { locked: [busy] });
    expect(existsSync(join(busy, "Default", "Cache"))).toBe(true);
  });

  it("trims any single profile's caches above the per-profile cap even under budget", async () => {
    const root = await setup();
    const big = await profile(root, "big", { login: 10 * KB, cache: 60 * KB, usedDaysAgo: 1, savedDaysAgo: 1 });
    const small = await profile(root, "small", { login: 10 * KB, cache: 20 * KB, usedDaysAgo: 1, savedDaysAgo: 1 });
    const out = await run(root, settings({ budgetBytes: 1e9, cacheCapBytes: 50 * KB }));
    expect(existsSync(join(big, "Default", "Cache"))).toBe(false);
    expect(existsSync(join(small, "Default", "Cache"))).toBe(true);
    expect(out.cacheTrimmedBytes).toBe(60 * KB);
  });

  it("the free-disk rule wins when it is stricter than the byte budget", async () => {
    const root = await setup();
    const a = await profile(root, "a", { login: 20 * KB, cache: 40 * KB, usedDaysAgo: 3, savedDaysAgo: 30 });
    // 60 KB of profiles, 1 MB budget, but only 10 KB free against a 40 KB floor: free 30 KB.
    const out = await run(root, settings({ budgetBytes: 1_000 * KB, minFreeBytes: 40 * KB }), { freeBytes: 10 * KB });
    expect(existsSync(join(a, "Default", "Cache"))).toBe(false);
    expect(out).toMatchObject({ totalBytes: 20 * KB, overBudget: false });
  });

  it("ignores files that are not profile directories", async () => {
    const root = await setup();
    await writeFile(join(root, "notes.txt"), "x");
    const out = await run(root, settings());
    expect(out.profileCount).toBe(0);
    expect(await readdir(root)).toEqual(["notes.txt"]);
  });
});

describe("profile cleanup settings", () => {
  it("defaults to 4 GiB, 2 GiB free, 150 MiB per profile and 30 days", () => {
    expect(profileCleanupSettings({})).toEqual({ budgetBytes: 4 * 1024 ** 3, minFreeBytes: 2 * 1024 ** 3, cacheCapBytes: 150 * 1024 ** 2, idleEvictDays: 30 });
  });

  it("fails loudly on a bad value", () => {
    expect(() => profileCleanupSettings({ HYPERCRAWL_PROFILE_BUDGET_BYTES: "4GB" })).toThrow(/HYPERCRAWL_PROFILE_BUDGET_BYTES/);
    expect(() => profileCleanupSettings({ HYPERCRAWL_PROFILE_IDLE_EVICT_DAYS: "0" })).toThrow(/HYPERCRAWL_PROFILE_IDLE_EVICT_DAYS/);
    expect(() => profileCleanupSettings({ HYPERCRAWL_PROFILE_CACHE_CAP_BYTES: "-5" })).toThrow(/HYPERCRAWL_PROFILE_CACHE_CAP_BYTES/);
    expect(profileCleanupSettings({ HYPERCRAWL_PROFILE_MIN_FREE_BYTES: "0" }).minFreeBytes).toBe(0);
  });
});

describe("ProfileCleanup worker", () => {
  it("runs at start, keeps the last result for /health, and reports a failed run", async () => {
    const root = await setup();
    await profile(root, "a", { login: 5 * KB, cache: 0, usedDaysAgo: 1, savedDaysAgo: 1 });
    const worker = new ProfileCleanup({ roots: [root], settings: settings(), now: () => NOW, tryLock: () => () => {}, log: () => {} });
    worker.start(3_600_000);
    await worker.stopAndWait();
    expect(worker.lastResult()).toMatchObject({ ok: true, profileCount: 1, totalBytes: 5 * KB });
    const broken = new ProfileCleanup({ roots: [root], settings: settings(), now: () => NOW, tryLock: () => () => {}, log: () => {},
      freeBytes: async () => { throw new Error("statfs failed"); } });
    broken.start(3_600_000);
    await broken.stopAndWait();
    expect(broken.lastResult()).toMatchObject({ ok: false, error: "statfs failed" });
  });
});

describe("createProfileCleanup", () => {
  it("is off without a profile root but still validates settings", () => {
    expect(createProfileCleanup({}, [], [undefined])).toBeInstanceOf(ProfileCleanup);
    expect(() => createProfileCleanup({ HYPERCRAWL_PROFILE_BUDGET_BYTES: "lots" }, [], [undefined])).toThrow(/HYPERCRAWL_PROFILE_BUDGET_BYTES/);
  });

  it("leaves a profile alone when either store (sites or LinkedIn) holds its lock", async () => {
    const root = await setup();
    const dir = await profile(root, "held", { login: 10 * KB, cache: 50 * KB, usedDaysAgo: 1, savedDaysAgo: 1 });
    const free = { tryLock: vi.fn(() => () => {}) };
    const busy = { tryLock: vi.fn(() => undefined) };
    const worker = createProfileCleanup({ HYPERCRAWL_PROFILE_CACHE_CAP_BYTES: "1000" }, [free, busy], [root, root])!;
    await worker.tick();
    expect(existsSync(join(dir, "Default", "Cache"))).toBe(true);
    expect(worker.lastResult()).toMatchObject({ ok: true, profileCount: 1 });
  });
});

describe("browser temp sweep inside the hourly cleanup", () => {
  const HOUR = 3_600_000;
  async function leftover(root: string, name: string, hoursAgo: number) {
    const dir = join(root, name);
    await mkdir(dir);
    await writeFile(join(dir, "f"), Buffer.alloc(KB));
    const at = new Date(NOW - hoursAgo * HOUR);
    await utimes(join(dir, "f"), at, at);
    await utimes(dir, at, at);
    return dir;
  }
  const deps = (root: string, temp: string, freeBytes: number, over: Partial<ProfileCleanupSettings> = {}) => ({
    roots: [root], settings: settings(over), tryLock: () => () => {}, now: () => NOW, freeBytes: async () => freeBytes, log: () => {},
    browserTemp: { dir: temp, maxAgeMs: 24 * HOUR },
  });

  it("removes old leftovers and reports them", async () => {
    const [root, temp] = [await setup(), await setup()];
    const old = await leftover(temp, "puppeteer_dev_profile-old", 48);
    const result = await cleanProfileStorage(deps(root, temp, 10_000 * KB));
    expect(existsSync(old)).toBe(false);
    expect(result).toMatchObject({ tempRemoved: 1, tempRemovedBytes: KB, lowDisk: false });
  });

  it("tightens the age limit to an hour when the disk is below the free-space minimum", async () => {
    const [root, temp] = [await setup(), await setup()];
    const fresh = await leftover(temp, "puppeteer_dev_profile-fresh", 2);
    const live = await leftover(temp, "puppeteer_dev_profile-now", 0);
    await cleanProfileStorage(deps(root, temp, KB, { minFreeBytes: 500 * KB }));
    expect(existsSync(fresh)).toBe(false);
    expect(existsSync(live)).toBe(true);
  });

  it("keeps a two-hour-old folder when the disk has room", async () => {
    const [root, temp] = [await setup(), await setup()];
    const fresh = await leftover(temp, "puppeteer_dev_profile-fresh", 2);
    await cleanProfileStorage(deps(root, temp, 10_000 * KB, { minFreeBytes: 500 * KB }));
    expect(existsSync(fresh)).toBe(true);
  });

  it("names a low disk as the problem instead of blaming the profiles", async () => {
    const [root, temp] = [await setup(), await setup()];
    const logs: string[] = [];
    const result = await cleanProfileStorage({ ...deps(root, temp, KB, { minFreeBytes: 500 * KB }), log: (m: string) => logs.push(m) });
    expect(result.lowDisk).toBe(true);
    expect(logs.join("\n")).toContain("LOW DISK");
    expect(logs.join("\n")).not.toContain("every remaining profile");
  });

  it("still cleans profiles when the sweep cannot run, and says why", async () => {
    const root = await setup();
    const dir = await profile(root, "p", { login: 10 * KB, cache: 2_000 * KB, usedDaysAgo: 1, savedDaysAgo: 30 });
    const logs: string[] = [];
    const result = await cleanProfileStorage({ ...deps(root, join(root, "no-such-temp"), 10_000 * KB), log: (m: string) => logs.push(m) });
    expect(result.tempError).toBeTruthy();
    expect(result.cacheTrimmedBytes).toBe(2_000 * KB);
    expect(existsSync(join(dir, "Default", "Cookies"))).toBe(true);
    expect(logs.join("\n")).toContain("sweep failed");
  });

  it("reports low disk when the disk it freed is not the full one", async () => {
    const [root, full] = [await setup(), await setup()];
    await profile(root, "p", { login: 10 * KB, cache: 2_000 * KB, usedDaysAgo: 1, savedDaysAgo: 30 });
    const result = await cleanProfileStorage({
      ...deps(root, full, 0, { minFreeBytes: 500 * KB }),
      freeBytes: async (path: string) => (path === full ? KB : 10_000 * KB),
    });
    expect(result.lowDisk).toBe(true);
  });

  it("reads the age limit from the environment and refuses a bad value", () => {
    expect(browserTempMaxAgeMs({})).toBe(24 * HOUR);
    expect(browserTempMaxAgeMs({ HYPERCRAWL_BROWSER_TEMP_MAX_AGE_HOURS: "6" })).toBe(6 * HOUR);
    expect(() => browserTempMaxAgeMs({ HYPERCRAWL_BROWSER_TEMP_MAX_AGE_HOURS: "0" })).toThrow(/HYPERCRAWL_BROWSER_TEMP_MAX_AGE_HOURS/);
  });

  it("still sweeps on a host with no profile directory", async () => {
    const temp = await setup();
    const old = await leftover(temp, "puppeteer_dev_profile-old", 48);
    vi.stubEnv("TMPDIR", temp);
    try {
      const cleanup = createProfileCleanup({ HYPERCRAWL_PROFILE_MIN_FREE_BYTES: "0" }, [], [undefined]);
      await cleanup.tick();
      const last = cleanup.lastResult();
      expect(last).toMatchObject({ ok: true, profileCount: 0, tempRemoved: 1, overBudget: false, lowDisk: false });
      expect(existsSync(old)).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  it("is switched on for the serving process, in the system temp directory", async () => {
    const [root, temp] = [await setup(), await setup()];
    const old = await leftover(temp, "puppeteer_dev_profile-old", 48);
    vi.stubEnv("TMPDIR", temp);
    try {
      const cleanup = createProfileCleanup({}, [{ tryLock: () => () => {} }], [root]);
      await cleanup?.tick();
      const last = cleanup?.lastResult();
      expect(last && last.ok && last.tempRemoved).toBe(1);
      expect(existsSync(old)).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });
});

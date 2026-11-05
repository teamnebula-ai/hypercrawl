/**
 * Automatic storage cleanup for persistent server browser profiles.
 *
 * Every saved login is a Chrome profile on the server's disk, and Chrome grows
 * caches without bound. Hourly and at startup this measures every profile and,
 * in two tiers, keeps the total under a budget:
 *
 *   1. Over budget: delete only cache directories inside profiles, least
 *      recently used profiles first. Cookies, localStorage and IndexedDB stay,
 *      so every login survives.
 *   2. Still over budget: evict whole profiles unused for the idle limit,
 *      oldest first. Never one in use (its lock is taken first) and never one
 *      saved in the last 7 days. Each eviction is logged with the owner who
 *      has to press Save again.
 *
 * Independently, any single profile whose caches pass the per-profile cap has
 * them trimmed. The budget is the stricter of the byte budget and keeping the
 * minimum free bytes on the disk.
 *
 * Each pass first sweeps leftover browser folders from the temp directory (see
 * browser-temp-cleanup.ts). Below the free-space minimum the sweep's age limit
 * drops to an hour, and the run reports LOW DISK so the cause is named.
 */

import { lstat, readdir, readFile, rm, stat, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanBrowserTemp } from "./browser-temp-cleanup.js";

type Env = Record<string, string | undefined>;

export interface ProfileCleanupSettings { budgetBytes: number; minFreeBytes: number; cacheCapBytes: number; idleEvictDays: number }

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** The sweep's age limit while the disk is below the free-space minimum. */
export const LOW_DISK_TEMP_AGE_MS = HOUR_MS;
/** A profile saved this recently is never evicted, whatever its last use. */
export const RECENT_SAVE_DAYS = 7;
export const PROFILE_CLEANUP_INTERVAL_MS = 3_600_000;

/** Chrome's cache directories; each is looked for at the profile root and one level down (Default/). */
export const CACHE_DIRS = ["Cache", "Code Cache", "GPUCache", join("Service Worker", "CacheStorage"), "ShaderCache", "GrShaderCache", "blob_storage"];

function intSetting(env: Env, name: string, fallback: number, min: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min) {
    throw new Error(`${name} must be a whole number${min > 0 ? ` of at least ${min}` : ""}, got '${raw}'`);
  }
  return Number(raw);
}

/** Read and validate the cleanup settings; a bad value stops startup. */
export function profileCleanupSettings(env: Env): ProfileCleanupSettings {
  return {
    budgetBytes: intSetting(env, "HYPERCRAWL_PROFILE_BUDGET_BYTES", 4 * GiB, 1),
    minFreeBytes: intSetting(env, "HYPERCRAWL_PROFILE_MIN_FREE_BYTES", 2 * GiB, 0),
    cacheCapBytes: intSetting(env, "HYPERCRAWL_PROFILE_CACHE_CAP_BYTES", 150 * MiB, 1),
    idleEvictDays: intSetting(env, "HYPERCRAWL_PROFILE_IDLE_EVICT_DAYS", 30, 1),
  };
}

/** How old a leftover browser folder must be before the sweep removes it. */
export function browserTempMaxAgeMs(env: Env): number {
  return intSetting(env, "HYPERCRAWL_BROWSER_TEMP_MAX_AGE_HOURS", 24, 1) * HOUR_MS;
}

export interface ProfileOwner { tenantId: string; domain: string; account: string }

export interface CleanupResult {
  at: string;
  profileCount: number;
  /** Profile bytes after this run. */
  totalBytes: number;
  budgetBytes: number;
  cacheTrimmedBytes: number;
  evicted: ProfileOwner[];
  /** True when the run could not get under budget. */
  overBudget: boolean;
  /** Leftover browser folders the temp sweep removed. */
  tempRemoved: number;
  tempRemovedBytes: number;
  /** Why the temp sweep could not run, when it could not. */
  tempError?: string;
  /** True when a disk stayed below the free-space minimum after this run. */
  lowDisk: boolean;
}

export interface CleanupDeps {
  roots: string[];
  settings: ProfileCleanupSettings;
  /** Take the profile's lock if it is free; undefined means in use, so leave it alone. */
  tryLock(dir: string): (() => void) | undefined;
  now?: () => number;
  /** Free bytes on the disk holding `root`. Defaults to statfs. */
  freeBytes?: (root: string) => Promise<number>;
  /** Where to sweep leftover browser folders, and how old they must be. Omitted, no sweep runs. */
  browserTemp?: { dir: string; maxAgeMs: number };
  log?: (message: string) => void;
}

async function bytesIn(path: string): Promise<number> {
  const info = await lstat(path).catch(() => undefined);
  if (!info) return 0;
  if (!info.isDirectory()) return info.isFile() ? info.size : 0;
  let total = 0;
  for (const name of await readdir(path).catch(() => [] as string[])) total += await bytesIn(join(path, name));
  return total;
}

async function cacheDirsOf(dir: string): Promise<string[]> {
  const bases = [dir];
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isDirectory()) bases.push(join(dir, e.name));
  const found: string[] = [];
  for (const base of bases) for (const c of CACHE_DIRS) if ((await lstat(join(base, c)).catch(() => undefined))?.isDirectory()) found.push(join(base, c));
  return found;
}

interface Profile { dir: string; bytes: number; cacheBytes: number; caches: string[]; lastUsed: number; savedAt: number; owner?: ProfileOwner }

async function mtimeOf(path: string): Promise<number | undefined> {
  return (await stat(path).catch(() => undefined))?.mtimeMs;
}

async function scan(root: string): Promise<Profile[]> {
  const out: Profile[] = [];
  for (const e of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory()) continue;
    const dir = join(root, e.name);
    const caches = await cacheDirsOf(dir);
    let cacheBytes = 0;
    for (const c of caches) cacheBytes += await bytesIn(c);
    const dirTime = (await mtimeOf(dir)) ?? 0;
    const savedAt = (await mtimeOf(`${dir}.exit.json`)) ?? dirTime;
    const pin = await readFile(`${dir}.exit.json`, "utf8").then((s) => JSON.parse(s) as { owner?: ProfileOwner }).catch(() => undefined);
    out.push({
      dir, bytes: await bytesIn(dir), cacheBytes, caches,
      lastUsed: (await mtimeOf(`${dir}.used`)) ?? savedAt, savedAt,
      ...(pin?.owner ? { owner: pin.owner } : {}),
    });
  }
  return out;
}

function ownerText(p: Profile): string {
  return p.owner ? `tenant ${p.owner.tenantId}, ${p.owner.domain}, account ${p.owner.account}` : `an unnamed profile (${p.dir})`;
}

/** One cleanup pass over every root. */
export async function cleanProfileStorage(deps: CleanupDeps): Promise<CleanupResult> {
  const now = (deps.now ?? Date.now)();
  const log = deps.log ?? ((m: string) => console.log(m));
  const free = deps.freeBytes ?? (async (root: string) => { const s = await statfs(root); return s.bavail * s.bsize; });
  const s = deps.settings;
  let temp = { removed: 0, removedBytes: 0 };
  let tempError: string | undefined;
  if (deps.browserTemp) {
    // A failed sweep must not stop the profile pass below.
    try {
      const { dir, maxAgeMs } = deps.browserTemp;
      const tight = (await free(dir)) < s.minFreeBytes;
      temp = await cleanBrowserTemp({ dir, maxAgeMs: tight ? Math.min(maxAgeMs, LOW_DISK_TEMP_AGE_MS) : maxAgeMs, now: () => now, log });
    } catch (err) {
      tempError = err instanceof Error ? err.message : String(err);
      log(`HyperCrawl browser temp: sweep failed: ${tempError}`);
    }
  }
  const profiles: Profile[] = [];
  let freeBytes = Infinity;
  for (const root of [...new Set(deps.roots)]) {
    profiles.push(...await scan(root));
    freeBytes = Math.min(freeBytes, await free(root));
  }
  let total = profiles.reduce((n, p) => n + p.bytes, 0);
  // Stricter of the byte budget and leaving minFreeBytes free on the disk.
  const budget = Math.max(0, Math.min(s.budgetBytes, total + freeBytes - s.minFreeBytes));
  let trimmed = 0;
  const evicted: ProfileOwner[] = [];
  let evictedCount = 0;

  const trim = async (p: Profile): Promise<boolean> => {
    if (!p.cacheBytes) return false;
    const release = deps.tryLock(p.dir);
    if (!release) return false;
    try {
      for (const c of p.caches) await rm(c, { recursive: true, force: true });
    } finally { release(); }
    total -= p.cacheBytes;
    trimmed += p.cacheBytes;
    p.bytes -= p.cacheBytes;
    p.cacheBytes = 0;
    return true;
  };

  for (const p of profiles) if (p.cacheBytes > s.cacheCapBytes) await trim(p);

  const lru = [...profiles].sort((a, b) => a.lastUsed - b.lastUsed);
  for (const p of lru) {
    if (total <= budget) break;
    await trim(p);
  }

  for (const p of lru) {
    if (total <= budget) break;
    if (now - p.lastUsed < s.idleEvictDays * DAY_MS || now - p.savedAt < RECENT_SAVE_DAYS * DAY_MS) continue;
    const release = deps.tryLock(p.dir);
    if (!release) continue;
    try {
      for (const f of [p.dir, `${p.dir}.exit.json`, `${p.dir}.used`]) await rm(f, { recursive: true, force: true });
    } finally { release(); }
    total -= p.bytes;
    evictedCount += 1;
    if (p.owner) evicted.push(p.owner);
    log(`HyperCrawl profiles: evicted ${ownerText(p)} (unused ${Math.floor((now - p.lastUsed) / DAY_MS)} days, ${p.bytes} bytes); they must save that login again`);
  }

  // Measured again, per disk: what this run freed may be on a different disk from the full one.
  let freeAfter = Infinity;
  for (const path of new Set([...deps.roots, ...(deps.browserTemp ? [deps.browserTemp.dir] : [])])) {
    freeAfter = Math.min(freeAfter, await free(path).catch(() => Infinity));
  }
  const result: CleanupResult = {
    at: new Date(now).toISOString(), profileCount: profiles.length - evictedCount, totalBytes: total, budgetBytes: budget,
    cacheTrimmedBytes: trimmed, evicted, overBudget: total > budget,
    tempRemoved: temp.removed, tempRemovedBytes: temp.removedBytes, lowDisk: freeAfter < s.minFreeBytes,
    ...(tempError ? { tempError } : {}),
  };
  if (trimmed || evicted.length || result.overBudget || temp.removed || result.lowDisk) {
    const problem = result.lowDisk ? `; LOW DISK, ${freeAfter} bytes free, minimum ${s.minFreeBytes}`
      : result.overBudget ? "; STILL OVER BUDGET, every remaining profile is in use or recently saved" : "";
    log(`HyperCrawl profiles: ${result.profileCount} profiles, ${total} bytes (budget ${budget}); trimmed ${trimmed} cache bytes, evicted ${evictedCount}, removed ${temp.removed} browser temp folders (${temp.removedBytes} bytes)${problem}`);
  }
  return result;
}

export type CleanupStatus = (CleanupResult & { ok: true }) | { ok: false; at: string; error: string };

/** Runs cleanProfileStorage at start and on every interval; keeps the last result for /health. */
export class ProfileCleanup {
  private timer: ReturnType<typeof setInterval> | undefined;
  private active: Promise<unknown> | undefined;
  private last: CleanupStatus | undefined;

  constructor(private readonly deps: CleanupDeps) {}

  lastResult(): CleanupStatus | undefined {
    return this.last;
  }

  async tick(): Promise<void> {
    try {
      this.last = { ok: true, ...(await cleanProfileStorage(this.deps)) };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.last = { ok: false, at: new Date((this.deps.now ?? Date.now)()).toISOString(), error };
      console.error(`HyperCrawl profiles: cleanup failed: ${error}`);
    }
  }

  private run(): void {
    if (this.active) return;
    this.active = this.tick().finally(() => { this.active = undefined; });
  }

  start(intervalMs = PROFILE_CLEANUP_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.run(), intervalMs);
    this.timer.unref?.();
    this.run();
  }

  async stopAndWait(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.active;
  }
}

/**
 * The serving process's cleanup over every configured profile root, or
 * undefined when no profile directory is set. Settings are validated even
 * then, so a typo fails at startup rather than when profiles are turned on.
 * Locks come from the same store instances that saves and crawls use.
 */
export function createProfileCleanup(env: Env, stores: Array<{ tryLock(dir: string): (() => void) | undefined } | undefined>, roots: Array<string | undefined>): ProfileCleanup | undefined {
  const settings = profileCleanupSettings(env);
  const maxAgeMs = browserTempMaxAgeMs(env);
  const dirs = roots.filter((r): r is string => Boolean(r));
  if (!dirs.length) return undefined;
  const live = stores.filter((s): s is { tryLock(dir: string): (() => void) | undefined } => Boolean(s));
  return new ProfileCleanup({
    roots: dirs, settings,
    browserTemp: { dir: tmpdir(), maxAgeMs },
    tryLock: (dir) => {
      const releases: Array<() => void> = [];
      for (const s of live) {
        const r = s.tryLock(dir);
        if (!r) { releases.forEach((f) => f()); return undefined; }
        releases.push(r);
      }
      return () => releases.forEach((f) => f());
    },
  });
}

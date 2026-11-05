/**
 * Removes the temporary folders browsers leave behind.
 *
 * Puppeteer and Playwright give each throwaway browser its own folder in the
 * system temp directory and delete it on a clean close. A killed or crashed
 * browser never gets that far, so the folders pile up until the disk is full,
 * and then every browser on the host dies mid-navigation.
 *
 * Only folders with a known browser prefix are candidates. One is removed when
 * this user owns it, nothing inside it was written within the age limit, and
 * its Chrome SingletonLock does not point at a live process. Saved logins are
 * not here: they live in the profile roots that profile-cleanup.ts manages.
 */

import { lstat, readdir, readlink, rm } from "node:fs/promises";
import { join } from "node:path";

export const BROWSER_TEMP_PREFIXES = [
  "puppeteer_dev_profile-", "playwright_chromiumdev_profile-", "playwright-artifacts-",
  ".org.chromium.Chromium.", "org.chromium.Chromium.", ".com.google.Chrome.", "com.google.Chrome.",
];

export interface BrowserTempDeps {
  dir: string;
  maxAgeMs: number;
  now?: () => number;
  /** This process's user. Defaults to process.getuid(). */
  uid?: number;
  isAlive?: (pid: number) => boolean;
  remove?: (path: string) => Promise<void>;
  log?: (message: string) => void;
}

export interface BrowserTempResult { removed: number; removedBytes: number; inUse: number; failed: number }

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Total size and newest write under `path`, without following symlinks. */
async function measure(path: string): Promise<{ bytes: number; newest: number }> {
  const info = await lstat(path).catch(() => undefined);
  if (!info) return { bytes: 0, newest: 0 };
  const seen = { bytes: info.isFile() ? info.size : 0, newest: info.mtimeMs };
  if (!info.isDirectory()) return seen;
  for (const name of await readdir(path).catch(() => [] as string[])) {
    const child = await measure(join(path, name));
    seen.bytes += child.bytes;
    seen.newest = Math.max(seen.newest, child.newest);
  }
  return seen;
}

/** True when the folder's SingletonLock names a live process, or cannot be read as a process id. */
async function lockedByLiveBrowser(dir: string, isAlive: (pid: number) => boolean): Promise<boolean> {
  const target = await readlink(join(dir, "SingletonLock")).catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? undefined : ""));
  if (target === undefined) return false;
  const pid = /-(\d+)$/.exec(target)?.[1];
  return pid ? isAlive(Number(pid)) : true;
}

/** One sweep of the temp directory. A folder that cannot be removed is logged and skipped. */
export async function cleanBrowserTemp(deps: BrowserTempDeps): Promise<BrowserTempResult> {
  const now = (deps.now ?? Date.now)();
  const uid = deps.uid ?? process.getuid?.();
  const isAlive = deps.isAlive ?? processIsAlive;
  const remove = deps.remove ?? ((path: string) => rm(path, { recursive: true, force: true }));
  const log = deps.log ?? ((m: string) => console.log(m));
  const result: BrowserTempResult = { removed: 0, removedBytes: 0, inUse: 0, failed: 0 };

  for (const name of await readdir(deps.dir)) {
    if (!BROWSER_TEMP_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    const path = join(deps.dir, name);
    const info = await lstat(path).catch(() => undefined);
    if (!info || info.isSymbolicLink() || (uid !== undefined && info.uid !== uid)) continue;
    const { bytes, newest } = await measure(path);
    if (now - newest < deps.maxAgeMs) continue;
    if (info.isDirectory() && await lockedByLiveBrowser(path, isAlive)) {
      result.inUse += 1;
      continue;
    }
    try {
      await remove(path);
      result.removed += 1;
      result.removedBytes += bytes;
    } catch (err) {
      result.failed += 1;
      log(`HyperCrawl browser temp: could not remove ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}

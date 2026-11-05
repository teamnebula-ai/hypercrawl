/**
 * Removes the temporary profile folders browsers leave behind.
 *
 * Puppeteer and Playwright give each throwaway browser a profile folder in the
 * system temp directory and delete it on a clean close. A killed or crashed
 * browser never gets that far, so the folders pile up until the disk is full,
 * and then every browser on the host dies mid-navigation.
 *
 * A folder is removed only when it has a known profile prefix, this user owns
 * it, nothing inside it was written within the age limit, and no running
 * process names it. Browsers carry their folder in --user-data-dir, headless
 * ones included, and an idle browser can go hours without writing, so the
 * process list is the check that protects it. When the process list or a
 * folder cannot be read, nothing is removed. Saved logins are not here: they
 * live in the profile roots that profile-cleanup.ts manages.
 */

import { execFile } from "node:child_process";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

export const BROWSER_TEMP_PREFIXES = ["puppeteer_dev_profile-", "puppeteer_dev_chrome_profile-", "playwright_chromiumdev_profile-"];

export interface BrowserTempDeps {
  dir: string;
  maxAgeMs: number;
  now?: () => number;
  /** This process's user. Defaults to process.getuid(). */
  uid?: number;
  /** Every running process's command line. Defaults to ps. */
  commands?: () => Promise<string>;
  remove?: (path: string) => Promise<void>;
  log?: (message: string) => void;
}

export interface BrowserTempResult { removed: number; removedBytes: number; inUse: number; failed: number }

async function psCommands(): Promise<string> {
  const { stdout } = await promisify(execFile)("ps", ["-axww", "-o", "command="], { maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

/** Total size and newest write under `path`. Anything unreadable counts as written just now. */
async function measure(path: string): Promise<{ bytes: number; newest: number }> {
  const gone = (err: NodeJS.ErrnoException) => err.code === "ENOENT";
  let info;
  try {
    info = await lstat(path);
  } catch (err) {
    return { bytes: 0, newest: gone(err as NodeJS.ErrnoException) ? 0 : Infinity };
  }
  const seen = { bytes: info.isFile() ? info.size : 0, newest: info.mtimeMs };
  if (!info.isDirectory()) return seen;
  let names: string[];
  try {
    names = await readdir(path);
  } catch (err) {
    return gone(err as NodeJS.ErrnoException) ? seen : { ...seen, newest: Infinity };
  }
  for (const name of names) {
    const child = await measure(join(path, name));
    seen.bytes += child.bytes;
    seen.newest = Math.max(seen.newest, child.newest);
  }
  return seen;
}

/** One sweep of the temp directory. A folder that cannot be removed is logged and skipped. */
export async function cleanBrowserTemp(deps: BrowserTempDeps): Promise<BrowserTempResult> {
  const now = (deps.now ?? Date.now)();
  const uid = deps.uid ?? process.getuid?.();
  const remove = deps.remove ?? ((path: string) => rm(path, { recursive: true, force: true }));
  const log = deps.log ?? ((m: string) => console.log(m));
  const result: BrowserTempResult = { removed: 0, removedBytes: 0, inUse: 0, failed: 0 };

  const expired: Array<{ name: string; path: string; bytes: number }> = [];
  for (const name of await readdir(deps.dir)) {
    if (!BROWSER_TEMP_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    const path = join(deps.dir, name);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isDirectory() || (uid !== undefined && info.uid !== uid)) continue;
    const { bytes, newest } = await measure(path);
    if (now - newest >= deps.maxAgeMs) expired.push({ name, path, bytes });
  }
  if (!expired.length) return result;

  // Read after the folders are chosen, so a browser started during the scan is seen.
  const running = await (deps.commands ?? psCommands)();
  for (const { name, path, bytes } of expired) {
    if (running.includes(name)) {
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

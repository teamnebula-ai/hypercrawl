/**
 * Backend resolution + lookup.
 *
 * `resolveBackend` mirrors the existing `stealthEnabled` / `resolveProxyUrl` precedence
 * pattern: an explicit option wins, else the `HYPERCRAWL_BACKEND` env, else the default
 * "playwright" (so existing behavior is unchanged). `getBackend` maps a resolved id to a
 * singleton backend instance.
 */

import type { BackendId, BrowserBackend } from "./types.js";
import { PlaywrightBackend } from "./playwright.js";
import { PuppeteerBackend } from "./puppeteer.js";

/**
 * Resolve which backend a job runs on. An explicit `opt` wins: the platform-capture stealth
 * path still passes "puppeteer" that way. Otherwise the job runs on "playwright". Generic
 * crawls never reach Puppeteer through the environment: `HYPERCRAWL_BACKEND=puppeteer` is
 * refused with an error, so a stale deploy setting cannot quietly route crawls onto it.
 */
export function resolveBackend(opt?: BackendId, env: NodeJS.ProcessEnv = process.env): BackendId {
  if (opt) return opt;
  if (env.HYPERCRAWL_BACKEND === "puppeteer") {
    throw new Error("HYPERCRAWL_BACKEND=puppeteer is no longer supported: crawls run on Playwright. Unset it.");
  }
  return "playwright";
}

// Backends are stateless singletons (each `open()` launches its own browser), so one
// instance per id is reused across jobs.
const backends: Record<BackendId, BrowserBackend> = {
  playwright: new PlaywrightBackend(),
  puppeteer: new PuppeteerBackend(),
};

/** Look up the backend implementation for a resolved id. */
export function getBackend(id: BackendId): BrowserBackend {
  return backends[id];
}

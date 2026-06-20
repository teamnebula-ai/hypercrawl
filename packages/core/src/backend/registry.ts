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
 * Resolve which backend a job runs on: an explicit `opt` wins; otherwise
 * `HYPERCRAWL_BACKEND` (only "puppeteer"/"playwright" are honored — anything else is
 * ignored); otherwise the unchanged default "playwright".
 */
export function resolveBackend(opt?: BackendId, env: NodeJS.ProcessEnv = process.env): BackendId {
  if (opt) return opt;
  const e = env.HYPERCRAWL_BACKEND;
  if (e === "puppeteer" || e === "playwright") return e;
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

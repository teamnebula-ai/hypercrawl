/**
 * Playwright, loaded on first use.
 *
 * Importing playwright costs ~200 ms, and a process that never opens a browser (the MCP
 * server answering initialize and tools/list, the read paths that stay on plain HTTP)
 * should not pay it. Every value use in core goes through here: `loadPlaywright()` where
 * the caller is async (all launches), `requirePlaywright()` for the one synchronous probe
 * (the installed-browser path). Both return the same module once loaded.
 */
import { createRequire } from "node:module";
import type * as PlaywrightModule from "playwright";

export type Playwright = typeof PlaywrightModule;

let loaded: Playwright | undefined;
let loading: Promise<Playwright> | undefined;

/** The playwright module; imported the first time it is asked for. */
export function loadPlaywright(): Promise<Playwright> {
  if (loaded) return Promise.resolve(loaded);
  loading ??= import("playwright").then(
    (m) => (loaded = m),
    (err: unknown) => {
      loading = undefined;
      throw err;
    },
  );
  return loading;
}

/**
 * The playwright module, loaded synchronously when no async load has happened yet. For
 * synchronous probes only (executablePath); launches use loadPlaywright().
 */
export function requirePlaywright(): Playwright {
  if (loaded) return loaded;
  // A CommonJS build has __filename and no import.meta.url; the ESM sources the reverse.
  const from = typeof __filename === "string" ? __filename : import.meta.url;
  loaded = createRequire(from)("playwright") as Playwright;
  return loaded;
}

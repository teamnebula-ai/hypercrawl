import { assertNoLinkedInStorageState } from "../linkedin-session.js";
/**
 * PlaywrightBackend — the default backend.
 *
 * This is a REFACTOR, not a behavior change: it lifts today's inline
 * `chromium.launch` + `newContext` + `applyStealth` + `applyEvalShim` +
 * `buildContextOptions` sequence (formerly spread across `withBrowser` /
 * `withContextPage` / `withDrivablePage`) behind a single `open()`. The capture
 * helpers now call this instead of touching `chromium` directly, so the default
 * path stays byte-for-byte identical.
 */

import { chromium, type Browser } from "playwright";
import {
  serverBrowserArgs,
  buildContextOptions,
  type ActionablePage,
  type NavigablePage,
  type ChallengePage,
} from "../browser.js";
import {
  applyStealth,
  applyEvalShim,
  applyStealthIdentity,
  stealthIdentityReady,
  clientHintRewriter,
  resolveStealthIdentity,
  type InitScriptTarget,
} from "../stealth.js";
import type { ResponseEmitter } from "../network.js";
import type { BrowserBackend, EnginePage, OpenPageSpec, OpenedPage } from "./types.js";
import type { OpenedDrivablePage } from "./driver-types.js";
import { BrowserPool } from "../browser-pool.js";
import { installEgressRouteGuard } from "../egress.js";

/**
 * One bounded pool per distinct launch signature.
 *
 * Every capture used to launch its own Chromium with nothing bounding the total, which
 * on a 2-vCPU/3.9 GB box means ten concurrent captures ask for ~4.6 GB and the machine
 * collapses (measured 2026-09-14). Going through a pool caps concurrency and reuses
 * browsers between captures; isolation is unaffected because each capture still gets
 * its OWN context, which is where cookies, storage and the proxy live.
 *
 * Keyed by launch signature because args are not interchangeable — a headful job and a
 * `--no-sandbox` job need different browsers — and a pool keyed loosely would hand a
 * caller a browser launched with someone else's flags.
 */
const pools = new Map<string, BrowserPool<Browser>>();

function poolFor(headless: boolean, args: string[]): BrowserPool<Browser> {
  const key = JSON.stringify({ headless, args });
  let pool = pools.get(key);
  if (!pool) {
    pool = new BrowserPool<Browser>(() => chromium.launch({ headless, args }), {
      // Opt-out that keeps the cap but restores launch-per-capture, for bisecting a
      // suspected cross-capture interaction without giving up the protection.
      reuse: process.env.HYPERCRAWL_BROWSER_REUSE !== "0",
    });
    pools.set(key, pool);
  }
  return pool;
}

/** Close every pooled browser. For test teardown and graceful shutdown. */
export async function closeBrowserPools(): Promise<void> {
  const all = [...pools.values()];
  pools.clear();
  await Promise.all(all.map((p) => p.close()));
}

export class PlaywrightBackend implements BrowserBackend {
  readonly id = "playwright" as const;

  async open(spec: OpenPageSpec): Promise<OpenedPage> {
    assertNoLinkedInStorageState(spec.storageState);
    // Headless by default; `headless: false` opens a real window (under Xvfb on the
    // headless server). serverBrowserArgs appends --no-sandbox/--disable-dev-shm-usage
    // when HYPERCRAWL_BROWSER_NOSANDBOX is set, merged with any caller launchArgs.
    const headless = spec.headless ?? true;
    const args = serverBrowserArgs(process.env, spec.launchArgs ?? []);
    // Wait for a slot rather than launching unconditionally: over the cap, queueing is
    // slower, and launching is an outage.
    const lease = await poolFor(headless, args).acquire();
    const browser = lease.browser;
    try {
      // buildContextOptions presents the shared realistic fingerprint (UA, locale,
      // viewport, Accept-Language) and folds in the resolved proxy + authed session.
      // One identity derived from the running browser (real major/full version, OS)
      // drives the UA, the Sec-CH-UA headers, navigator.userAgentData and the profile.
      const identity = await resolveStealthIdentity(browser, spec.userAgent !== undefined ? { userAgent: spec.userAgent } : {});
      const context = await browser.newContext(
        buildContextOptions({
          userAgent: identity.userAgent,
          storageState: spec.storageState,
          proxyUrl: spec.proxyUrl,
        }),
      );
      // Inject anti-bot stealth (Playwright's hand-rolled STEALTH_SCRIPTS) before any
      // navigation, the identity into each page, then the esbuild __name eval shim.
      await applyStealth(context as unknown as InitScriptTarget, spec.stealth, process.env, Math.random, identity);
      await applyStealthIdentity(context, identity);
      await applyEvalShim(context as unknown as InitScriptTarget);
      // Egress policy at the browser target (every tab, popup, frame, worker and
      // redirect hop), plus Sec-CH-UA normalization on every request it continues.
      await installEgressRouteGuard(context, { requestHeaders: clientHintRewriter(identity) });
      const page = await context.newPage();
      await stealthIdentityReady(context, page);
      const enginePage = page as unknown as EnginePage &
        ActionablePage &
        NavigablePage &
        ChallengePage &
        ResponseEmitter;
      return {
        page: enginePage,
        // close() tears down the per-capture context and RETURNS the browser to the
        // pool; the pool decides whether it is reused or retired. Closing the browser
        // here would defeat recycling and leave the slot held.
        close: async (): Promise<void> => {
          await context.close().catch(() => {});
          await lease.release(true);
        },
      };
    } catch (err) {
      // A failure after the lease but before we hand back close() would otherwise strand
      // the slot. Release it as FAILED so the browser is retired rather than reused.
      await lease.release(false);
      throw err;
    }
  }

  /**
   * Open a realistic Playwright context + page for the drive/agent + learn paths and hand
   * it back WITHOUT navigating or auto-closing (the caller drives + owns its lifecycle).
   * This is exactly today's `withDrivablePage` context setup (newContext +
   * buildContextOptions + applyStealth + applyEvalShim + newPage), now behind the backend
   * so `withDrivablePage` can route through `openDrivable` and a puppeteer job can use the
   * Puppeteer backend's equivalent. The injected-browser escape hatch is handled by
   * `withDrivablePage` itself (Playwright-only), not here.
   */
  async openDrivable(spec: OpenPageSpec): Promise<OpenedDrivablePage> {
    assertNoLinkedInStorageState(spec.storageState);
    const headless = spec.headless ?? true;
    const args = serverBrowserArgs(process.env, spec.launchArgs ?? []);
    const lease = await poolFor(headless, args).acquire();
    const browser = lease.browser;
    try {
      const identity = await resolveStealthIdentity(browser, spec.userAgent !== undefined ? { userAgent: spec.userAgent } : {});
      const context = await browser.newContext(
        buildContextOptions({
          userAgent: identity.userAgent,
          storageState: spec.storageState,
          proxyUrl: spec.proxyUrl,
        }),
      );
      await applyStealth(context as unknown as InitScriptTarget, spec.stealth, process.env, Math.random, identity);
      await applyStealthIdentity(context, identity);
      // Shim esbuild's __name helper so functions passed to page.evaluate run in-browser
      // (the agent's read_page snapshot needs this under tsx).
      await applyEvalShim(context as unknown as InitScriptTarget);
      // Egress policy at the browser target (every tab, popup, frame, worker and hop).
      await installEgressRouteGuard(context, { requestHeaders: clientHintRewriter(identity) });
      const page = await context.newPage();
      await stealthIdentityReady(context, page);
      const enginePage = page as unknown as EnginePage;
      return {
        page: enginePage,
        // The concrete Playwright Page, surfaced raw for `withDrivablePage` and the agent
        // adapter (the same object as `page`, just runtime-typed at the seam).
        rawPage: page,
        close: async (): Promise<void> => {
          await context.close().catch(() => {});
          await lease.release(true);
        },
      };
    } catch (err) {
      await lease.release(false);
      throw err;
    }
  }

  /** Playwright's bundled Chromium path, or null when it can't be resolved. */
  executablePath(): string | null {
    try {
      const p = chromium.executablePath();
      return p || null;
    } catch {
      return null;
    }
  }
}

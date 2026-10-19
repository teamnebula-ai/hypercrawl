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

import { chromium } from "playwright";
import {
  serverBrowserArgs,
  buildContextOptions,
  type ActionablePage,
  type NavigablePage,
  type ChallengePage,
} from "../browser.js";
import { applyStealth, applyEvalShim, type InitScriptTarget } from "../stealth.js";
import type { ResponseEmitter } from "../network.js";
import type { BrowserBackend, EnginePage, OpenPageSpec, OpenedPage } from "./types.js";
import type { OpenedDrivablePage } from "./driver-types.js";

export class PlaywrightBackend implements BrowserBackend {
  readonly id = "playwright" as const;

  async open(spec: OpenPageSpec): Promise<OpenedPage> {
    assertNoLinkedInStorageState(spec.storageState);
    // Headless by default; `headless: false` opens a real window (under Xvfb on the
    // headless server). serverBrowserArgs appends --no-sandbox/--disable-dev-shm-usage
    // when HYPERCRAWL_BROWSER_NOSANDBOX is set, merged with any caller launchArgs.
    const headless = spec.headless ?? true;
    const args = serverBrowserArgs(process.env, spec.launchArgs ?? []);
    const browser = await chromium.launch({ headless, args });
    try {
      // buildContextOptions presents the shared realistic fingerprint (UA, locale,
      // viewport, Accept-Language) and folds in the resolved proxy + authed session.
      const context = await browser.newContext(
        buildContextOptions({
          userAgent: spec.userAgent,
          storageState: spec.storageState,
          proxyUrl: spec.proxyUrl,
        }),
      );
      // Inject anti-bot stealth (Playwright's hand-rolled STEALTH_SCRIPTS) before any
      // navigation, then the esbuild __name eval shim — same order as before.
      await applyStealth(context as unknown as InitScriptTarget, spec.stealth);
      await applyEvalShim(context as unknown as InitScriptTarget);
      const page = await context.newPage();
      const enginePage = page as unknown as EnginePage &
        ActionablePage &
        NavigablePage &
        ChallengePage &
        ResponseEmitter;
      return {
        page: enginePage,
        // close() tears down the context AND the browser, since open() launched it.
        close: async (): Promise<void> => {
          await context.close();
          await browser.close();
        },
      };
    } catch (err) {
      // A failure after launch but before we hand back close() would otherwise leak
      // the browser — tear it down before propagating.
      await browser.close();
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
    const browser = await chromium.launch({ headless, args });
    try {
      const context = await browser.newContext(
        buildContextOptions({
          userAgent: spec.userAgent,
          storageState: spec.storageState,
          proxyUrl: spec.proxyUrl,
        }),
      );
      await applyStealth(context as unknown as InitScriptTarget, spec.stealth);
      // Shim esbuild's __name helper so functions passed to page.evaluate run in-browser
      // (the agent's read_page snapshot needs this under tsx).
      await applyEvalShim(context as unknown as InitScriptTarget);
      const page = await context.newPage();
      const enginePage = page as unknown as EnginePage;
      return {
        page: enginePage,
        // The concrete Playwright Page, surfaced raw for `withDrivablePage` and the agent
        // adapter (the same object as `page`, just runtime-typed at the seam).
        rawPage: page,
        close: async (): Promise<void> => {
          await context.close();
          await browser.close();
        },
      };
    } catch (err) {
      await browser.close();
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

/**
 * The pluggable browser-backend seam.
 *
 * `@hypercrawl/core`'s capture/challenge/captcha/proxy-feedback pipeline is written
 * entirely against minimal STRUCTURAL surfaces (`ActionablePage`, `NavigablePage`,
 * `ChallengePage`, `ResponseEmitter`, ...), never against Playwright's concrete types.
 * That means a job can run on a second browser runtime — a true Puppeteer
 * (`puppeteer-extra` + `puppeteer-extra-plugin-stealth`) stack — for hard anti-bot
 * targets, with every shared engine feature still working over whatever backend the
 * job picks. A backend's whole job is to (a) launch a browser, (b) open a realistic
 * context + page, and (c) hand back a page object that satisfies the engine's surfaces.
 *
 * The default backend stays "playwright", so existing callers are byte-for-byte
 * unaffected; "puppeteer" is the opt-in stealth escalation.
 */

import type { ActionablePage, NavigablePage, ChallengePage, StorageState } from "../browser.js";
import type { ResponseEmitter } from "../network.js";
import type { OpenedDrivablePage } from "./driver-types.js";
import type { BrowserIdentity } from "../identity.js";

/** Which browser runtime a job runs on. */
export type BackendId = "playwright" | "puppeteer";

/**
 * Resolved, backend-neutral spec for opening a realistic page. By the time a backend's
 * `open()` receives this, the caller has already run `resolveProxyUrl` (so `proxyUrl`
 * is a concrete URL string or undefined) and resolved the `stealth`/`headless` flags;
 * the backend just realizes them in its own runtime's API. UA/viewport/headers/locale
 * default to the same realistic desktop-Chrome fingerprint both backends present, so
 * the only on-the-wire difference between them is the stealth implementation.
 */
export interface OpenPageSpec {
  /** Run a real (non-headless) window. Default true (headless). */
  headless?: boolean;
  /** Extra chromium launch args; merged with `serverBrowserArgs(...)` by the backend. */
  launchArgs?: string[];
  /** Explicit UA; when omitted the UA is derived from the running browser (stealth.ts). */
  userAgent?: string;
  /** Viewport; defaults to the identity's (host default identity when none). */
  viewport?: { width: number; height: number };
  /**
   * The browser identity: seeded device profile, viewport/screen/DPR, locale,
   * timezone and Accept-Language. Omitted: the host default identity.
   */
  identity?: BrowserIdentity;
  /** Extra HTTP headers (e.g. `Accept-Language`). */
  extraHTTPHeaders?: Record<string, string>;
  /** Browser locale (e.g. "en-US"); overrides the identity's language when set. */
  locale?: string;
  /** Already-resolved proxy URL (http/https/socks5, optional user:pass@). */
  proxyUrl?: string;
  /** Authed session (cookies + localStorage origins) from the encrypted session store. */
  storageState?: StorageState;
  /** Inject anti-bot stealth. Default true. */
  stealth?: boolean;
}

/**
 * A live page normalized to the engine's structural surfaces. Both Playwright's `Page`
 * and the Puppeteer page satisfy this, so the shared capture pipeline runs over it
 * unchanged. (`ResponseEmitter` is included so `recordApiTraffic` can attach — Batch 2
 * wires the recording session; the surface is already here.)
 */
export interface EnginePage extends ActionablePage, NavigablePage, ChallengePage, ResponseEmitter {
  content(): Promise<string>;
  url(): string;
  title(): Promise<string>;
  /** Run a page-context expression (captcha solving and the challenge pipeline). */
  evaluate(expression: string): Promise<unknown>;
}

/** A page opened by a backend, plus a teardown handle. */
export interface OpenedPage {
  page: EnginePage;
  /** Tear down the context (and the browser when `open()` launched it). */
  close(): Promise<void>;
}

/** A browser runtime that can open a realistic page for the capture pipeline. */
export interface BrowserBackend {
  readonly id: BackendId;
  open(spec: OpenPageSpec): Promise<OpenedPage>;
  /**
   * Open a realistic page for the DRIVE/agent + learn-recording paths. Unlike `open`
   * (capture: open -> navigate -> capture -> close, all owned by the helper), this hands
   * the live page back to the CALLER, who drives it and owns its lifecycle via `close()`.
   * Same realistic context setup as `open` (UA/viewport/headers/locale/proxy/sessions/
   * stealth/headless); the difference is only who navigates and when it closes. Returns the
   * concrete page (see `OpenedDrivablePage` for the core/agent split rationale).
   */
  openDrivable(spec: OpenPageSpec): Promise<OpenedDrivablePage>;
  /** Path to this backend's browser binary, or null when it's not installed. */
  executablePath(): string | null;
}

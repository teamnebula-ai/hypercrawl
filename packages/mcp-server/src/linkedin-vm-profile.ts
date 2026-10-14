/**
 * The hosted server's own LinkedIn browser profile, one per tenant.
 *
 * LinkedIn ends a session that shows up in a browser it has never seen: an
 * exported `li_at` injected into a fresh context lasted a few requests (see
 * DrivablePageOptions.userDataDir in core/browser.ts). So the server never
 * copies a cookie. A person signs in once through guided login, in a browser
 * that keeps its profile on disk, and later reads reopen that same profile.
 * To LinkedIn the server is one more device of that member, always on the same
 * residential exit.
 *
 * Rules this file enforces:
 *  - the profile directory is derived from a hash of the tenant id, so no
 *    tenant can name, guess or reach another tenant's directory;
 *  - a profile is single-writer: one login or read at a time per tenant;
 *  - every open goes through the tenant's sticky exit, never the server's IP,
 *    and a read refuses an exit that differs from the one the login used.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { withDrivablePage } from "@hypercrawl/core";
import type { OpenedBrowser, LoginPage } from "./guided-login.js";
import { pageCookies, VIEWPORT } from "./guided-login.js";

type Env = Record<string, string | undefined>;

export const LINKEDIN_PROFILE_DIR_ENV = "HYPERCRAWL_LINKEDIN_PROFILE_DIR";
/** The pool label the profile's sticky exit is derived from; one profile per tenant. */
export const LINKEDIN_PROFILE_LABEL = "vm-profile";

/**
 * The configured profile root, or undefined when the hosted LinkedIn profile is
 * off. A relative path throws: it would land wherever the service happened to
 * start, and a profile that moves is a new device to LinkedIn.
 */
export function linkedInProfileRoot(env: Env): string | undefined {
  const raw = env[LINKEDIN_PROFILE_DIR_ENV]?.trim();
  if (!raw) return undefined;
  if (!isAbsolute(raw)) throw new Error(`${LINKEDIN_PROFILE_DIR_ENV} must be an absolute path, got '${raw}'`);
  return raw;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class LinkedInProfileBusyError extends Error {
  constructor() {
    super("this tenant's LinkedIn profile is in use by another login or read; try again shortly");
    this.name = "LinkedInProfileBusyError";
  }
}

export interface LinkedInProfileDeps {
  root: string;
  /** The tenant's sticky residential exit; throws when none is configured. */
  resolveExit(tenantId: string): Promise<string> | string;
  /** Launch the persistent browser. Defaults to a Playwright persistent context. */
  launch?(input: { userDataDir: string; proxyUrl: string; headless: boolean }): Promise<OpenedBrowser>;
}

export interface OpenedProfile {
  browser: OpenedBrowser;
  proxyUrl: string;
  /** Close the browser (flushing the profile) and free the tenant's lock. Idempotent. */
  close(): Promise<void>;
}

export class LinkedInVmProfiles {
  private readonly held = new Set<string>();
  private readonly waiters = new Map<string, Array<() => void>>();

  constructor(private readonly deps: LinkedInProfileDeps) {}

  /** The tenant's profile directory. Hashed, so a tenant id cannot traverse paths. */
  dirFor(tenantId: string): string {
    if (!tenantId) throw new Error("a tenant is required for the LinkedIn profile");
    return join(this.deps.root, `tenant-${digest(`linkedin:${tenantId}`).slice(0, 32)}`);
  }

  private pinFile(tenantId: string): string {
    return `${this.dirFor(tenantId)}.exit.json`;
  }

  /**
   * Open the tenant's profile. "login" pins the exit it used; "read" refuses to
   * open when there is no pinned login or the exit has changed since, because a
   * signed-in profile appearing from a new IP is what gets an account checked.
   * `wait: false` fails at once when the profile is busy (logins); reads queue.
   */
  async open(tenantId: string, opts: { mode: "login" | "read"; headless: boolean; wait: boolean; waitMs?: number }): Promise<OpenedProfile> {
    const dir = this.dirFor(tenantId);
    const release = await this.acquire(tenantId, opts.wait, opts.waitMs ?? 120_000);
    let browser: OpenedBrowser | undefined;
    try {
      const proxyUrl = await this.deps.resolveExit(tenantId);
      if (!proxyUrl) throw new Error("no residential proxy is configured; refusing to open LinkedIn from the server's own IP");
      // Only a hash is stored. The whole URL counts: a sticky session id can live
      // in the username or password, and either changing means a new IP.
      const pin = digest(`exit:${proxyUrl}`);
      if (opts.mode === "read") {
        const saved = await readFile(this.pinFile(tenantId), "utf8").then((s) => (JSON.parse(s) as { exit?: string }).exit).catch(() => undefined);
        if (!saved) throw new Error("this server has no LinkedIn sign-in for this tenant yet; run LinkedIn guided login (hypercrawl_auth_login_start, platform linkedin) first");
        if (saved !== pin) throw new Error("the residential exit for this tenant's LinkedIn profile changed since sign-in; run LinkedIn guided login again so LinkedIn sees one consistent location");
      }
      await mkdir(dir, { recursive: true, mode: 0o700 });
      browser = await (this.deps.launch ?? launchProfileBrowser)({ userDataDir: dir, proxyUrl, headless: opts.headless });
      if (opts.mode === "login") await writeFile(this.pinFile(tenantId), JSON.stringify({ exit: pin }), { mode: 0o600 });
      let closed = false;
      const opened = browser;
      return {
        browser: opened, proxyUrl,
        close: async () => {
          if (closed) return;
          closed = true;
          try { await opened.close(); } catch { /* the profile is still released */ }
          release();
        },
      };
    } catch (err) {
      await browser?.close().catch(() => {});
      release();
      throw err;
    }
  }

  private async acquire(tenantId: string, wait: boolean, waitMs: number): Promise<() => void> {
    while (this.held.has(tenantId)) {
      if (!wait) throw new LinkedInProfileBusyError();
      await new Promise<void>((resolve, reject) => {
        const list = this.waiters.get(tenantId) ?? [];
        const timer = setTimeout(() => {
          const i = list.indexOf(wake);
          if (i >= 0) list.splice(i, 1);
          reject(new LinkedInProfileBusyError());
        }, waitMs);
        timer.unref?.();
        const wake = () => { clearTimeout(timer); resolve(); };
        list.push(wake);
        this.waiters.set(tenantId, list);
      });
    }
    this.held.add(tenantId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held.delete(tenantId);
      this.waiters.get(tenantId)?.shift()?.();
    };
  }
}

/**
 * A Playwright persistent profile on this host's display (the VM serves under
 * xvfb-run). `cdpUrl: ""` stops HYPERCRAWL_BROWSER_CDP from silently swapping
 * the tenant's profile for some other attached browser.
 */
export async function launchProfileBrowser(input: { userDataDir: string; proxyUrl: string; headless: boolean }): Promise<OpenedBrowser> {
  const { page, close } = await withDrivablePage({
    userDataDir: input.userDataDir, proxy: input.proxyUrl, headless: input.headless, viewport: VIEWPORT, cdpUrl: "",
  });
  return { page: page as unknown as LoginPage, close, cookies: () => pageCookies(page) };
}

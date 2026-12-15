/**
 * Persistent server browser profiles, one per (tenant, site domain, account).
 *
 * A site ends a session that shows up in a browser it has never seen: an
 * exported cookie injected into a fresh context lasted a few requests on
 * LinkedIn (see DrivablePageOptions.userDataDir in core/browser.ts). A profile
 * kept on disk, always launched through the same sticky residential exit and
 * with the same user agent, is instead one steady device to the site.
 *
 * LinkedIn is the only caller today (linkedin-vm-profile.ts). The store is
 * generic so moving the Collector's "Save <site> login" for every other site
 * onto profiles is a wiring change, not a new store.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Cookie } from "@hypercrawl/bridge";
import { accountBrowserIdentity, withDrivablePage, type BrowserIdentity } from "@hypercrawl/core";
import type { LoginPage, OpenedBrowser } from "./guided-login.js";
import { pageCookies, VIEWPORT } from "./guided-login.js";

type Env = Record<string, string | undefined>;

export const PROFILE_DIR_ENV = "HYPERCRAWL_PROFILE_DIR";
export const LINKEDIN_PROFILE_DIR_ENV = "HYPERCRAWL_LINKEDIN_PROFILE_DIR";

/** An absolute directory from `name`, undefined when blank. A relative one throws: a profile that moves is a new device. */
export function absoluteDirEnv(env: Env, name: string): string | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  if (!isAbsolute(raw)) throw new Error(`${name} must be an absolute path, got '${raw}'`);
  return raw;
}

/** Root for per-site profiles: HYPERCRAWL_PROFILE_DIR, else the LinkedIn root. */
export function siteProfileRoot(env: Env): string | undefined {
  return absoluteDirEnv(env, PROFILE_DIR_ENV) ?? absoluteDirEnv(env, LINKEDIN_PROFILE_DIR_ENV);
}

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export interface ProfileKey { tenantId: string; domain: string; account: string }

export interface LaunchInput {
  userDataDir: string; proxyUrl: string; headless: boolean; userAgent?: string;
  /** The profile's seeded identity (tenant:domain:account): device, locale, timezone. */
  identity?: BrowserIdentity;
}

export class ProfileBusyError extends Error {
  constructor(message = "this browser profile is in use by another login or read; try again shortly") {
    super(message);
    this.name = "ProfileBusyError";
  }
}

/** Why a seed failed, so a route can answer with the right status. */
export class ProfileSeedError extends Error {
  constructor(readonly phase: "busy" | "open" | "verify" | "apply", message: string) {
    super(message);
    this.name = "ProfileSeedError";
  }
}

export interface SiteProfileDeps {
  root: string;
  /** The profile's sticky residential exit; throws when none is configured. */
  resolveExit(key: ProfileKey): Promise<string> | string;
  launch?(input: LaunchInput): Promise<OpenedBrowser>;
  /** The directory name for a key. Defaults to a hash of all three parts. */
  dirName?(key: ProfileKey): string;
  /** Site-specific wording for the errors a person acts on. */
  messages?: Partial<{ notSignedIn: string; exitChanged: string; busy: string }>;
}

export interface OpenedProfile {
  browser: OpenedBrowser;
  proxyUrl: string;
  /** Close the browser (flushing the profile) and free its lock. Idempotent. */
  close(): Promise<void>;
}

export interface SeedInput {
  cookies: Cookie[];
  userAgent?: string;
  /** Playwright storageState origins: set on each origin before verify. */
  localStorage?: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
  /** Confirm the profile is signed in. Return a reason to reject the seed. */
  verify(page: OpenedBrowser["page"]): Promise<string | undefined>;
}

interface StoragePage {
  goto(url: string, opts: { waitUntil: "domcontentloaded"; timeout: number }): Promise<unknown>;
  evaluate<A>(fn: (arg: A) => void, arg: A): Promise<unknown>;
}

export class SiteProfiles {
  private readonly held = new Set<string>();
  private readonly waiters = new Map<string, Array<() => void>>();

  constructor(private readonly deps: SiteProfileDeps) {}

  /** The profile's directory. Hashed, so no key part can traverse paths. */
  dirFor(key: ProfileKey): string {
    if (!key.tenantId || !key.domain || !key.account) throw new Error("a tenant, domain and account are required for a browser profile");
    const name = this.deps.dirName?.(key) ?? `site-${digest(JSON.stringify([key.tenantId, key.domain, key.account])).slice(0, 32)}`;
    return join(this.deps.root, name);
  }

  private pinFile(key: ProfileKey): string {
    return `${this.dirFor(key)}.exit.json`;
  }

  /**
   * Record the exit a signed-in profile uses, so reads refuse any other, and
   * the user agent its session came from, so every later launch presents the
   * same browser. Only hashes of the exit are stored.
   */
  async pinExit(key: ProfileKey, proxyUrl: string, userAgent?: string): Promise<void> {
    // The owner is kept so storage cleanup can name who must save again (profile-cleanup.ts).
    const pin = { exit: digest(`exit:${proxyUrl}`), ...(userAgent ? { userAgent } : {}), owner: key };
    await writeFile(this.pinFile(key), JSON.stringify(pin), { mode: 0o600 });
  }

  private async readPin(key: ProfileKey): Promise<{ exit?: string; userAgent?: unknown; failedAt?: unknown } | undefined> {
    return readFile(this.pinFile(key), "utf8").then((s) => JSON.parse(s) as { exit?: string }).catch(() => undefined);
  }

  /** "none": never signed in here; "failed": a crawl hit the site's login page; else "ready". */
  async status(key: ProfileKey): Promise<"none" | "ready" | "failed"> {
    const pin = await this.readPin(key);
    if (!pin?.exit) return "none";
    return pin.failedAt ? "failed" : "ready";
  }

  /**
   * A crawl through this profile landed on the site's login page: reads refuse
   * it until a fresh save (seed() rewrites the pin). The profile is kept.
   */
  async markFailed(key: ProfileKey): Promise<void> {
    const pin = await this.readPin(key);
    if (!pin?.exit) return;
    await writeFile(this.pinFile(key), JSON.stringify({ ...pin, failedAt: new Date().toISOString() }), { mode: 0o600 });
  }

  /** The message a person acts on when a profile's login stopped working. */
  failedMessage(key: ProfileKey): string {
    return `the saved ${key.domain} login stopped working on the server; press Save on ${key.domain} again in the Collector`;
  }

  /**
   * "login" pins the exit it used; "read" refuses to open without a pinned
   * sign-in or after the exit changed, and launches with the pinned user agent;
   * "seed" launches with the given user agent and pins nothing (seed() pins on
   * success). `wait: false` fails at once when the profile is busy.
   */
  async open(key: ProfileKey, opts: { mode: "login" | "read" | "seed"; headless: boolean; wait: boolean; waitMs?: number; userAgent?: string }): Promise<OpenedProfile> {
    const dir = this.dirFor(key);
    const release = await this.acquire(dir, opts.wait, opts.waitMs ?? 120_000);
    let browser: OpenedBrowser | undefined;
    try {
      const proxyUrl = await this.deps.resolveExit(key);
      if (!proxyUrl) throw new Error(`no residential proxy is configured; refusing to open ${key.domain} from the server's own IP`);
      let userAgent = opts.mode === "seed" ? opts.userAgent : undefined;
      if (opts.mode === "read") {
        const saved = await this.readPin(key);
        if (!saved?.exit) throw new Error(this.deps.messages?.notSignedIn ?? `this server has no ${key.domain} sign-in for this tenant yet`);
        if (saved.failedAt) throw new Error(this.failedMessage(key));
        if (saved.exit !== digest(`exit:${proxyUrl}`)) throw new Error(this.deps.messages?.exitChanged ?? `the residential exit for this ${key.domain} profile changed since sign-in; save the login again`);
        userAgent = typeof saved.userAgent === "string" ? saved.userAgent : undefined;
      }
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // Last use, for storage cleanup's least-recently-used order.
      await writeFile(`${dir}.used`, "", { mode: 0o600 });
      const identity = accountBrowserIdentity({ tenantId: key.tenantId, platform: key.domain, label: key.account });
      browser = await (this.deps.launch ?? launchProfileBrowser)({ userDataDir: dir, proxyUrl, headless: opts.headless, identity, ...(userAgent ? { userAgent } : {}) });
      if (opts.mode === "login") await this.pinExit(key, proxyUrl);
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

  /**
   * Put a login into the profile: cookies (overwriting same-named ones, keeping
   * everything else), optional localStorage, then verify. On any failure the
   * cookies and keys this seed set are taken back and nothing is pinned.
   */
  async seed(key: ProfileKey, input: SeedInput, opts: { navTimeoutMs?: number } = {}): Promise<void> {
    let profile: OpenedProfile;
    try {
      profile = await this.open(key, { mode: "seed", headless: false, wait: false, ...(input.userAgent ? { userAgent: input.userAgent } : {}) });
    } catch (err) {
      throw new ProfileSeedError(err instanceof ProfileBusyError ? "busy" : "open", (err as Error).message);
    }
    const browser = profile.browser;
    const page = browser.page as unknown as StoragePage;
    let addedCookies = false;
    const setOrigins: NonNullable<SeedInput["localStorage"]> = [];
    try {
      if (!browser.addCookies || !browser.removeCookies) throw new ProfileSeedError("open", "this server profile cannot take a saved login");
      await browser.addCookies(input.cookies);
      addedCookies = true;
      for (const o of input.localStorage ?? []) {
        await page.goto(o.origin, { waitUntil: "domcontentloaded", timeout: opts.navTimeoutMs ?? 30_000 });
        setOrigins.push(o);
        await page.evaluate((items) => { for (const i of items) (globalThis as unknown as { localStorage: Storage }).localStorage.setItem(i.name, i.value); }, o.localStorage);
      }
      const reason = await input.verify(browser.page);
      if (reason) throw new ProfileSeedError("verify", reason);
      await this.pinExit(key, profile.proxyUrl, input.userAgent);
    } catch (err) {
      for (const o of setOrigins) {
        await page.goto(o.origin, { waitUntil: "domcontentloaded", timeout: opts.navTimeoutMs ?? 30_000 })
          .then(() => page.evaluate((names) => { for (const n of names) (globalThis as unknown as { localStorage: Storage }).localStorage.removeItem(n); }, o.localStorage.map((i) => i.name)))
          .catch(() => {});
      }
      if (addedCookies) await browser.removeCookies!(input.cookies).catch(() => {});
      throw err instanceof ProfileSeedError ? err : new ProfileSeedError("apply", (err as Error).message);
    } finally {
      await profile.close();
    }
  }

  /** Take a profile's lock only when it is free (storage cleanup); undefined when busy. */
  tryLock(dir: string): (() => void) | undefined {
    if (this.held.has(dir)) return undefined;
    this.held.add(dir);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held.delete(dir);
      this.waiters.get(dir)?.shift()?.();
    };
  }

  private async acquire(dir: string, wait: boolean, waitMs: number): Promise<() => void> {
    const busy = () => new ProfileBusyError(this.deps.messages?.busy);
    while (this.held.has(dir)) {
      if (!wait) throw busy();
      await new Promise<void>((resolve, reject) => {
        const list = this.waiters.get(dir) ?? [];
        const timer = setTimeout(() => {
          const i = list.indexOf(wake);
          if (i >= 0) list.splice(i, 1);
          reject(busy());
        }, waitMs);
        timer.unref?.();
        const wake = () => { clearTimeout(timer); resolve(); };
        list.push(wake);
        this.waiters.set(dir, list);
      });
    }
    this.held.add(dir);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held.delete(dir);
      this.waiters.get(dir)?.shift()?.();
    };
  }
}

/**
 * A Playwright persistent profile on this host's display (the VM serves under
 * xvfb-run). `cdpUrl: ""` stops HYPERCRAWL_BROWSER_CDP from silently swapping
 * the profile for some other attached browser.
 */
export async function launchProfileBrowser(input: LaunchInput): Promise<OpenedBrowser> {
  const { page, close } = await withDrivablePage({
    userDataDir: input.userDataDir, proxy: input.proxyUrl, headless: input.headless, viewport: VIEWPORT, cdpUrl: "",
    // LinkedIn/server profile reads are text/HTML; drop media so sticky IProyal exits bill less.
    // Guided login (headless:false) keeps an empty list so the live view is unblocked.
    blockResources: input.headless === false ? [] : ["image", "font", "media"],
    ...(input.userAgent ? { userAgent: input.userAgent } : {}),
    ...(input.identity ? { identity: input.identity } : {}),
  });
  const context = (page as unknown as { context(): PlaywrightContext }).context();
  return {
    page: page as unknown as LoginPage, close, cookies: () => pageCookies(page),
    addCookies: (cookies) => context.addCookies(cookies.map(toPlaywrightCookie)),
    removeCookies: async (cookies) => {
      for (const c of cookies) await context.clearCookies({ name: c.name, domain: c.domain, path: c.path });
    },
  };
}

interface PlaywrightCookie {
  name: string; value: string; domain: string; path: string; expires: number;
  httpOnly: boolean; secure: boolean; sameSite?: "Strict" | "Lax" | "None";
}
interface PlaywrightContext {
  addCookies(cookies: PlaywrightCookie[]): Promise<void>;
  clearCookies(filter: { name: string; domain: string; path: string }): Promise<void>;
}

function toPlaywrightCookie(c: Cookie): PlaywrightCookie {
  return {
    name: c.name, value: c.value, domain: c.domain, path: c.path || "/",
    // -1 is Playwright's session cookie.
    expires: typeof c.expires === "number" && c.expires > 0 ? c.expires : -1,
    httpOnly: Boolean(c.httpOnly), secure: Boolean(c.secure),
    ...(c.sameSite === "Strict" || c.sameSite === "Lax" || c.sameSite === "None" ? { sameSite: c.sameSite } : {}),
  };
}

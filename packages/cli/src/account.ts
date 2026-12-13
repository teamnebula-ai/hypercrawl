import { isLinkedInDomain, assertNoLinkedInStorageState, LINKEDIN_PROFILE_REQUIRED } from "@hypercrawl/core";
/**
 * Account-pool enrollment — the write path to `platform_accounts` the AccountPool
 * reads from. `auth save` captures a logged-in session into the per-DOMAIN
 * `sessions` store; the ban-heavy native providers (Instagram, X, Facebook,
 * LinkedIn) instead draw from a per-PLATFORM pool of labelled accounts, each
 * pinned to a sticky residential exit and carrying health state. Nothing wrote
 * that table, so the pool could never be stocked — this closes that gap.
 *
 * Enrollment captures the session exactly like `auth save` (Collector extension
 * over the WS bridge) and stores it via `AccountStore.put` under
 * (platform, label), with the account's sticky proxy. It enrolls as `healthy`:
 * capturing a live logged-in session IS the verification, and the pool excludes
 * `unverified` accounts from selection — enrolling unverified would deadlock
 * (never selected → never proven). The store injects for tests.
 */

import { AccountStore, type AccountMeta, type StorageState } from "@hypercrawl/registry";
import type { Cookie } from "@hypercrawl/bridge";
import { cookiesToStorageState, pullCookiesViaBridge } from "./session.js";
import { siteNativeProxy } from "@hypercrawl/mcp-server";

type Env = Record<string, string | undefined>;

/** Canonical capture domain per platform id (where the login cookies live). */
const PLATFORM_DOMAINS: Record<string, string> = {
  instagram: "instagram.com",
  x: "x.com",
  twitter: "x.com",
  facebook: "facebook.com",
  tiktok: "tiktok.com",
  linkedin: "linkedin.com",
};

function tenantOf(env: Env): string {
  return env.HYPERCRAWL_TENANT_ID || "local";
}

/**
 * Mask the password in a proxy URL for DISPLAY (`user:pass@host` -> `user:***@host`).
 * Account listings surface `proxyUrl`, which carries the sticky residential
 * password; never echo it in a tool response or terminal. The pool uses the full
 * URL from `getState`/`listMeta`, not from these display paths.
 */
export function maskProxyUrl(url: string | undefined): string | undefined {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (u.password) u.password = "***";
    return u.toString();
  } catch {
    // Unparseable — blunt-mask anything between `:` and `@` to avoid leaking it.
    return url.replace(/:\/\/([^:@/]+):[^@/]+@/, "://$1:***@");
  }
}

/** The set of store methods enrollment needs, so tests pass a fake. */
export interface AccountStoreLike {
  put(input: {
    tenantId: string;
    platform: string;
    label: string;
    storageState: StorageState;
    proxyUrl?: string;
    health?: "healthy" | "cooling" | "banned" | "unverified";
  }): Promise<void>;
  listAllMeta(tenantId: string): Promise<AccountMeta[]>;
  deleteAccount(tenantId: string, platform: string, label: string): Promise<number>;
  getState(tenantId: string, id: string): Promise<StorageState | null>;
  markHealth(
    tenantId: string,
    id: string,
    patch: {
      health?: "healthy" | "cooling" | "banned" | "unverified";
      banCount?: number;
      lastOkAt?: number | null;
      cooldownUntil?: number | null;
    },
  ): Promise<void>;
  /** Durable leases (the DB-backed AccountStore has them); verify holds one while probing. */
  acquireLease?: AccountStore["acquireLease"];
  releaseLease?: AccountStore["releaseLease"];
}

export interface AccountSaveOpts {
  /** Platform id: instagram | x | facebook | tiktok | linkedin. */
  platform: string;
  /** Human label distinguishing accounts of the same platform (e.g. "burner-1"). */
  label: string;
  /** Override the capture domain (defaults to the platform's canonical domain). */
  domain?: string;
  /** Sticky residential exit to pin this account to (recommended for social). */
  proxyUrl?: string;
  /** Injected capture (tests); defaults to the Collector-extension bridge pull. */
  pullCookies?: (domain: string) => Promise<Cookie[]>;
  /** Injected store (tests); defaults to a DB-backed AccountStore. */
  store?: AccountStoreLike;
}

export interface AccountSaveResult {
  platform: string;
  label: string;
  cookieCount: number;
}

/**
 * Capture a logged-in session for `platform` and enroll it in the pool. Reuses
 * the auth_save capture path; persists via AccountStore.put as a `healthy`
 * account under (platform, label) with its sticky proxy.
 */
export async function accountSave(env: Env, opts: AccountSaveOpts): Promise<AccountSaveResult> {
  if (!opts.platform) throw new Error("account save: --platform is required");
  if (!opts.label) throw new Error("account save: --label is required");
  // Canonicalize aliases so the stored platform id matches what the pool selects
  // by (the capture layer resolves x.com/twitter.com to "x"). Enrolling under
  // "twitter" would otherwise orphan the account — never selected, never verified.
  const platform = opts.platform === "twitter" ? "x" : opts.platform;
  const domain = opts.domain ?? PLATFORM_DOMAINS[platform] ?? platform;
  if (platform.toLowerCase() === "linkedin" || isLinkedInDomain(domain)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  const pull = opts.pullCookies ?? ((d: string) => pullCookiesViaBridge(env, d));
  const cookies = await pull(domain);
  assertNoLinkedInStorageState({ cookies });
  const state = cookiesToStorageState(cookies);
  const store = opts.store ?? new AccountStore();
  await store.put({
    tenantId: tenantOf(env),
    platform,
    label: opts.label,
    storageState: state,
    ...(opts.proxyUrl ? { proxyUrl: opts.proxyUrl } : {}),
    health: "healthy",
  });
  return { platform, label: opts.label, cookieCount: state.cookies.length };
}

/** Pool platform for a saved login's domain. Only these sites have an account pool. */
const POOL_PLATFORM_BY_DOMAIN: Record<string, string> = {
  "x.com": "x",
  "twitter.com": "x",
  "instagram.com": "instagram",
  "facebook.com": "facebook",
  "tiktok.com": "tiktok",
};

/**
 * Enroll a login the Collector just saved as a pool account, pinned to the site's
 * configured residential exit. The exit comes from this server's environment, so the
 * proxy password never travels to the extension. Refuses, rather than pinning a
 * datacenter or ISP exit that the site blocks.
 */
export async function enrollSavedLogin(
  env: Env,
  input: { domain: string; account: string; cookies: unknown[] },
  opts: { store?: AccountStoreLike } = {},
): Promise<{ platform: string; label: string }> {
  const domain = input.domain.toLowerCase().replace(/^www\./, "");
  const platform = POOL_PLATFORM_BY_DOMAIN[domain];
  if (!platform) throw Object.assign(new Error(`${domain} has no account pool`), { status: 400 });
  const exit = siteNativeProxy(env, `https://${domain}/`);
  if (!exit) {
    const key = `HYPERCRAWL_NATIVE_PROXY_${domain.replace(/[^a-z0-9]/g, "_").toUpperCase()}`;
    throw Object.assign(new Error(`no residential exit is configured for ${domain} (set ${key})`), { status: 409 });
  }
  const label = input.account ? `acct-${input.account}` : "saved";
  await accountSave(env, {
    platform,
    label,
    domain,
    proxyUrl: exit,
    pullCookies: async () => input.cookies as Cookie[],
    ...(opts.store ? { store: opts.store } : {}),
  });
  return { platform, label };
}

export interface AccountListOpts {
  store?: AccountStoreLike;
}

/** List all pooled accounts for the current tenant (health / ban / cooldown / proxy). */
export async function accountList(env: Env, opts: AccountListOpts = {}): Promise<AccountMeta[]> {
  const store = opts.store ?? new AccountStore();
  const metas = await store.listAllMeta(tenantOf(env));
  return metas
    .map((m) => (m.proxyUrl ? { ...m, proxyUrl: maskProxyUrl(m.proxyUrl) } : m))
    .sort((a, b) => a.platform.localeCompare(b.platform) || a.label.localeCompare(b.label));
}

/** Live probe: does a native capture through this session actually return data? */
export type AccountProbe = (input: {
  platform: string;
  storageState: StorageState;
  proxyUrl?: string;
}) => Promise<boolean>;

export interface AccountVerifyOpts {
  platform: string;
  label: string;
  /** The live probe — the CLI wires the real one (browser capture); tests pass a fake. */
  probe: AccountProbe;
  store?: AccountStoreLike;
  now?: () => number;
}

export interface AccountVerifyResult {
  platform: string;
  label: string;
  /** Whether an account with this (platform, label) was found + had a stored session. */
  found: boolean;
  /** Whether the live probe returned data (session authenticates). */
  ok: boolean;
  /** Another worker holds the account's lease right now; nothing was probed. */
  busy?: true;
  retryAfterSec?: number;
  /** Lease/health state after the verify (read-only). */
  strikes?: number;
  reauthRequired?: boolean;
}

/** Default cooldown applied when a probe fails (mirrors the pool's 30-min soft-fail). */
const VERIFY_COOLDOWN_MS = 30 * 60_000;

/**
 * Verify an enrolled account with a real capture: load its session, run the
 * probe, and write the health back — `healthy` (stamped lastOkAt) when the probe
 * returns data, `cooling` when it doesn't. Catches a dead/expired login at
 * enrollment time instead of on first real traffic. Orchestration is pure over
 * the injected store + probe; the live capture lives in the probe.
 */
export async function verifyAccount(env: Env, opts: AccountVerifyOpts): Promise<AccountVerifyResult> {
  if (!opts.platform || !opts.label) throw new Error("account verify: --platform and --label are required");
  if (opts.platform.toLowerCase() === "linkedin") throw new Error(LINKEDIN_PROFILE_REQUIRED);
  const store = opts.store ?? new AccountStore();
  const tenantId = tenantOf(env);
  const meta = (await store.listAllMeta(tenantId)).find(
    (m) => m.platform === opts.platform && m.label === opts.label,
  );
  if (!meta) return { platform: opts.platform, label: opts.label, found: false, ok: false };
  const state = await store.getState(tenantId, meta.id);
  if (!state) return { platform: opts.platform, label: opts.label, found: false, ok: false };

  // Hold the account while probing so a verify never drives it alongside a
  // capture. Verify is an operator check, so it spends no rate budget.
  const clock = opts.now ?? Date.now;
  const leased = store.acquireLease && store.releaseLease
    ? await store.acquireLease({
        tenantId, platform: opts.platform, purpose: "verify", holder: `cli:${process.pid}`,
        ttlMs: 120_000, now: clock(), budget: { perHour: 0, perDay: 0 }, accountId: meta.id,
      })
    : undefined;
  if (leased && !leased.ok) {
    return {
      platform: opts.platform, label: opts.label, found: true, ok: false, busy: true,
      ...(leased.retryAfterMs ? { retryAfterSec: Math.ceil(leased.retryAfterMs / 1000) } : {}),
    };
  }
  let ok = false;
  try {
    ok = await opts.probe({
      platform: opts.platform,
      storageState: state,
      ...(meta.proxyUrl ? { proxyUrl: meta.proxyUrl } : {}),
    });
    const now = clock();
    await store.markHealth(
      tenantId,
      meta.id,
      ok
        ? { health: "healthy", lastOkAt: now, cooldownUntil: null }
        : { health: "cooling", cooldownUntil: now + VERIFY_COOLDOWN_MS },
    );
  } finally {
    if (leased?.ok) {
      await store.releaseLease!(leased.lease, ok ? { strikes: 0, reauthRequired: false, lastBlockReason: null } : {}, clock());
    }
  }
  if (!leased) return { platform: opts.platform, label: opts.label, found: true, ok };
  return {
    platform: opts.platform, label: opts.label, found: true, ok,
    strikes: ok ? 0 : meta.strikes ?? 0, reauthRequired: ok ? false : meta.reauthRequired ?? false,
  };
}

export interface AccountRemoveOpts {
  platform: string;
  label: string;
  store?: AccountStoreLike;
}

/** Retire a pooled account (e.g. one that's permanently banned). Returns rows removed. */
export async function accountRemove(env: Env, opts: AccountRemoveOpts): Promise<number> {
  if (!opts.platform || !opts.label) throw new Error("account remove: --platform and --label are required");
  const store = opts.store ?? new AccountStore();
  return store.deleteAccount(tenantOf(env), opts.platform, opts.label);
}

/** The cookie each platform sets only once someone is logged in. */
const LOGIN_COOKIES: Record<string, string> = {
  x: "auth_token", instagram: "sessionid", facebook: "c_user", tiktok: "sessionid", linkedin: "li_at",
};

/**
 * An account store that enrolls on a remote HyperCrawl server through
 * POST /v1/accounts, so a session read from THIS machine's browser profile
 * (`--from-browser comet`) lands in the server's pool. The server pins it to its
 * own residential exit. Refuses a session that is not logged in, because an
 * enrolled logged-out session reads as "healthy" until its first failed capture.
 */
export function remoteAccountStore(
  baseUrl: string,
  apiKey: string | undefined,
  post: typeof fetch = fetch,
): AccountStoreLike {
  if (!apiKey) throw new Error("account add --remote needs HYPERCRAWL_API_KEY (an hc_ key for the server's tenant)");
  const url = new URL("/v1/accounts", baseUrl);
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    throw new Error("account add --remote requires an https URL");
  }
  const unsupported = async (): Promise<never> => {
    throw new Error("only enrollment is supported against a remote server");
  };
  return {
    put: async (input) => {
      if (input.platform.toLowerCase() === "linkedin") throw new Error(LINKEDIN_PROFILE_REQUIRED);
      assertNoLinkedInStorageState(input.storageState);
      const needed = LOGIN_COOKIES[input.platform];
      const cookies = input.storageState.cookies as Array<{ name?: string; value?: string }>;
      if (needed && !cookies.some((c) => c.name === needed && c.value)) {
        throw new Error(`no ${needed} cookie for ${input.platform}: log in to ${input.platform} in that browser profile first`);
      }
      const res = await post(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          platform: input.platform, label: input.label, storageState: input.storageState,
          ...(input.proxyUrl ? { proxy: input.proxyUrl } : {}),
        }),
      });
      if (!res.ok) throw new Error(`server refused the account: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    },
    listAllMeta: unsupported,
    deleteAccount: unsupported,
    getState: unsupported,
    markHealth: unsupported,
  };
}

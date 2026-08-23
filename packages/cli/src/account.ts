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
  const domain = opts.domain ?? PLATFORM_DOMAINS[opts.platform] ?? opts.platform;
  const pull = opts.pullCookies ?? ((d: string) => pullCookiesViaBridge(env, d));
  const cookies = await pull(domain);
  const state = cookiesToStorageState(cookies);
  const store = opts.store ?? new AccountStore();
  await store.put({
    tenantId: tenantOf(env),
    platform: opts.platform,
    label: opts.label,
    storageState: state,
    ...(opts.proxyUrl ? { proxyUrl: opts.proxyUrl } : {}),
    health: "healthy",
  });
  return { platform: opts.platform, label: opts.label, cookieCount: state.cookies.length };
}

export interface AccountListOpts {
  store?: AccountStoreLike;
}

/** List all pooled accounts for the current tenant (health / ban / cooldown / proxy). */
export async function accountList(env: Env, opts: AccountListOpts = {}): Promise<AccountMeta[]> {
  const store = opts.store ?? new AccountStore();
  const metas = await store.listAllMeta(tenantOf(env));
  return metas.sort((a, b) => a.platform.localeCompare(b.platform) || a.label.localeCompare(b.label));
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

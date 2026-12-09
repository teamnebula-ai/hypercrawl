import { isLinkedInDomain, assertNoLinkedInStorageState, LINKEDIN_PROFILE_REQUIRED } from "@hypercrawl/core";
import { loadConfig, type StorageState, type StorageStateCookie } from "@hypercrawl/shared";
import { deleteSession, getSessions, markProfileSeeded, putSession, listSessions, signedOutError, sessionAccount } from "@hypercrawl/registry";
import { startBridgeServer, type Cookie } from "@hypercrawl/bridge";

type Env = Record<string, string | undefined>;

export type { StorageState, StorageStateCookie };

function mapSameSite(s: Cookie["sameSite"]): "Lax" | "Strict" | "None" {
  if (s === "Strict" || s === "None" || s === "Lax") return s;
  // "unspecified" or undefined -> Lax
  return "Lax";
}

/**
 * Chromium's per-cookie ceiling: name + value must fit in 4096 bytes. CDP
 * enforces it on the whole batch, so one oversized entry is not a partial loss.
 */
export const MAX_COOKIE_BYTES = 4096;

/** name + value measured the way the browser measures it, not in UTF-16 units. */
export function cookieByteLength(c: Pick<Cookie, "name" | "value">): number {
  return Buffer.byteLength(c.name ?? "", "utf8") + Buffer.byteLength(c.value ?? "", "utf8");
}

/**
 * Split captured cookies into the ones a browser will accept and the names of
 * the ones it will not.
 *
 * This exists because `Storage.setCookies` rejects the ENTIRE batch with
 * "Invalid cookie fields" when any single cookie breaks the 4096-byte limit.
 * A Cloudflare challenge blob routinely does, so without this a saved session
 * looks healthy in `auth list` and then fails every crawl that loads it. Losing
 * one transient cookie beats losing the whole login.
 */
export function splitOversizedCookies(cookies: Cookie[]): { kept: Cookie[]; dropped: string[] } {
  const kept: Cookie[] = [];
  const dropped: string[] = [];
  for (const c of cookies) {
    if (cookieByteLength(c) > MAX_COOKIE_BYTES) dropped.push(c.name);
    else kept.push(c);
  }
  return { kept, dropped };
}

export function cookiesToStorageState(cookies: Cookie[]): StorageState {
  return {
    cookies: splitOversizedCookies(cookies).kept.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.expires ?? -1,
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
      sameSite: mapSameSite(c.sameSite),
    })),
    origins: [],
  };
}

/**
 * Resolve the tenant for CLI session operations. P0: a single tenant for the
 * whole process, defaulted at the boundary.
 * TODO P1 — derive tenant from the authed api-key / Firebase context.
 */
function tenantOf(env: Env): string {
  return env.HYPERCRAWL_TENANT_ID || "local";
}

export interface AuthSaveOpts {
  pullCookies?: (domain: string) => Promise<Cookie[]>;
}

export interface AuthSaveResult {
  domain: string;
  /** The site's user id the login was saved under ("" for sites without an account rule). */
  account?: string;
  cookieCount: number;
  /** Names of cookies left out for exceeding the 4096-byte browser limit. */
  droppedOversized: string[];
}

/** Capture cookies for a domain from the Collector extension via the WS bridge.
 *  Exported so account enrollment reuses the exact same capture path as auth_save. */
export async function pullCookiesViaBridge(env: Env, domain: string): Promise<Cookie[]> {
  if (isLinkedInDomain(domain)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  return pullViaBridge(env, domain);
}

async function pullViaBridge(env: Env, domain: string): Promise<Cookie[]> {
  // Production path: ephemeral bridge, wait for Collector extension, pull, shut down.
  const cfg = loadConfig(env);
  const bridge = await startBridgeServer({ port: cfg.wsPort, host: cfg.wsHost, handlers: {} });
  try {
    const deadline = Date.now() + 30_000;
    let lastErr: unknown;
    while (Date.now() < deadline) {
      try {
        return await bridge.callExtension<Cookie[]>({ type: "cookies.pull", domain }, 5_000);
      } catch (err) {
        lastErr = err;
        if (!(err instanceof Error) || !/bridge_unavailable/.test(err.message)) throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    // The bridge listens on this machine only. When HyperCrawl runs on a server,
    // no browser can reach it, so say what does work instead of just "timed out".
    const reason = lastErr instanceof Error ? lastErr.message : "timed out waiting for the Collector extension to connect";
    throw new Error(
      `${reason}. The Collector bridge only reaches a browser on the same machine as HyperCrawl. ` +
        `For a hosted server, sign in to ${domain} in Chrome and use the Collector's ` +
        `"Save <site> login" button, which pushes the cookies to POST /v1/sessions.`,
    );
  } finally {
    await bridge.stop();
  }
}

/**
 * Capture a logged-in session for `domain`: pull cookies from the Collector
 * extension (via the WS bridge) and persist them ENCRYPTED in the per-tenant
 * sessions store. The cookie-pull flow is unchanged; only persistence moved
 * from a plaintext <dataDir>/sessions/<domain>.json file to the encrypted DB.
 */
export async function authSave(env: Env, domain: string, opts: AuthSaveOpts = {}): Promise<AuthSaveResult> {
  if (isLinkedInDomain(domain)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  const pull = opts.pullCookies ?? ((d: string) => pullViaBridge(env, d));
  return storeSessionCookies(env, domain, await pull(domain));
}

/**
 * Persist cookies captured for `domain`, encrypted, for the current tenant.
 * Shared by the bridge pull above and by `POST /v1/sessions`, where the
 * Collector extension pushes a signed-in browser's cookies to a hosted server
 * that its localhost bridge can never reach. The REST route validates the
 * cookies before they get here.
 */
export async function storeSessionCookies(env: Env, domain: string, cookies: Cookie[]): Promise<AuthSaveResult> {
  if (isLinkedInDomain(domain)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  assertNoLinkedInStorageState({ cookies });
  // A signed-out browser must never replace a working login, so refuse it here,
  // before anything is written. Each signed-in account gets its own row.
  const who = sessionAccount(domain, cookies);
  if (who.known && !who.signedIn) throw new Error(signedOutError(domain, who.missing));
  const account = who.known ? who.account : "";
  const { dropped } = splitOversizedCookies(cookies);
  const state = cookiesToStorageState(cookies);
  await putSession(tenantOf(env), domain, state, undefined, account);
  return { domain, account, cookieCount: state.cookies.length, droppedOversized: dropped };
}

/**
 * Send cookies captured on THIS machine to a HyperCrawl server's
 * POST /v1/sessions, so its crawls of `domain` run signed in. This is the
 * command-line twin of the Collector's "Save <site> login" button: the
 * server stores them encrypted under the API key's tenant. Refuses an empty
 * capture before sending, because an empty session reads as saved but logs
 * nothing in.
 */
export async function pushSessionRemote(
  baseUrl: string,
  apiKey: string | undefined,
  domain: string,
  cookies: Cookie[],
  post: typeof fetch = fetch,
): Promise<AuthSaveResult> {
  if (isLinkedInDomain(domain)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  assertNoLinkedInStorageState({ cookies });
  if (!apiKey) throw new Error("auth save --remote needs HYPERCRAWL_API_KEY (an hc_ key for the server's tenant)");
  const url = new URL("/v1/sessions", baseUrl);
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    throw new Error("auth save --remote requires an https URL");
  }
  if (cookies.length === 0) throw new Error(`no cookies for ${domain}: log in to ${domain} in that browser profile first`);
  const res = await post(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ domain, cookies }),
  });
  if (!res.ok) throw new Error(`server refused the session: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { saved: AuthSaveResult };
  return body.saved;
}

/**
 * Delete the current tenant's saved logins for exactly `domain`: one account's
 * when `account` is given, otherwise every account's. Returns rows deleted.
 */
export function authDelete(env: Env, domain: string, account?: string): Promise<number> {
  return deleteSession(tenantOf(env), domain, account);
}

export interface AuthListEntry {
  domain: string;
  /** The site's user id for this login ("" for sites without an account rule). */
  account: string;
  cookieCount: number;
  savedAt: string;
  /** When a crawl with this login last landed on the login page. */
  failedAt?: string;
  /** When this login was seeded into a persistent server browser profile. */
  profileSeededAt?: string;
}

/** Mark the tenant's login for exactly (domain, account) as living in a server browser profile. */
export function markSessionProfile(env: Env, domain: string, account: string): Promise<number> {
  return markProfileSeeded(tenantOf(env), domain, account);
}

/**
 * Load the best stored host session under the caller's tenant, with the row's
 * saved and failed times attached. Cookie values stay inside the state object;
 * callers that only need to report age read `savedAt` and `failedAt`.
 */
export async function authLoad(
  env: Env,
  domain: string,
): Promise<(StorageState & { savedAt: string; failedAt?: string }) | null> {
  if (isLinkedInDomain(domain)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  const best = (await getSessions(tenantOf(env), domain))[0];
  if (!best) return null;
  return {
    ...best.state,
    savedAt: best.updatedAt.toISOString(),
    ...(best.failedAt ? { failedAt: best.failedAt.toISOString() } : {}),
  };
}

/**
 * List sessions saved for the current tenant. Each entry decrypts to count its
 * cookies (an explicit, tenant-scoped listing command). Ordered by domain.
 */
export async function authList(env: Env): Promise<AuthListEntry[]> {
  const tenantId = tenantOf(env);
  const rows = await listSessions(tenantId);
  const entries: AuthListEntry[] = [];
  const decrypted = new Map<string, Awaited<ReturnType<typeof getSessions>>>();
  for (const row of rows) {
    if (!decrypted.has(row.domain)) decrypted.set(row.domain, await getSessions(tenantId, row.domain));
    const saved = decrypted.get(row.domain)!.find((s) => s.domain === row.domain && s.account === row.account);
    entries.push({
      domain: row.domain,
      account: row.account,
      cookieCount: saved && Array.isArray(saved.state.cookies) ? saved.state.cookies.length : 0,
      savedAt: row.updatedAt.toISOString(),
      ...(row.failedAt ? { failedAt: row.failedAt.toISOString() } : {}),
      ...(row.profileSeededAt ? { profileSeededAt: row.profileSeededAt.toISOString() } : {}),
    });
  }
  return entries;
}

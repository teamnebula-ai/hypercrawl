import { loadConfig } from "@hypercrawl/shared";
import { getSession, putSession, listSessions, type StorageState } from "@hypercrawl/registry";
import { startBridgeServer, type Cookie } from "@hypercrawl/bridge";

type Env = Record<string, string | undefined>;

export type { StorageState };

export interface StorageStateCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Lax" | "Strict" | "None";
}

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
  cookieCount: number;
  /** Names of cookies left out for exceeding the 4096-byte browser limit. */
  droppedOversized: string[];
}

/** Capture cookies for a domain from the Collector extension via the WS bridge.
 *  Exported so account enrollment reuses the exact same capture path as auth_save. */
export async function pullCookiesViaBridge(env: Env, domain: string): Promise<Cookie[]> {
  return pullViaBridge(env, domain);
}

async function pullViaBridge(env: Env, domain: string): Promise<Cookie[]> {
  // Production path: ephemeral bridge, wait for Collector extension, pull, shut down.
  const cfg = loadConfig(env);
  const bridge = await startBridgeServer({ port: cfg.wsPort, handlers: {} });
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
    throw lastErr ?? new Error("timed out waiting for the Collector extension to connect");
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
  const pull = opts.pullCookies ?? ((d: string) => pullViaBridge(env, d));
  const cookies = await pull(domain);
  const { dropped } = splitOversizedCookies(cookies);
  const state = cookiesToStorageState(cookies);
  await putSession(tenantOf(env), domain, state);
  return { domain, cookieCount: state.cookies.length, droppedOversized: dropped };
}

export interface AuthListEntry {
  domain: string;
  cookieCount: number;
  savedAt: string;
}

/**
 * List sessions saved for the current tenant. Each entry decrypts to count its
 * cookies (an explicit, tenant-scoped listing command). Ordered by domain.
 */
export async function authList(env: Env): Promise<AuthListEntry[]> {
  const tenantId = tenantOf(env);
  const rows = await listSessions(tenantId);
  const entries: AuthListEntry[] = [];
  for (const row of rows) {
    const state = await getSession(tenantId, row.domain);
    entries.push({
      domain: row.domain,
      cookieCount: state && Array.isArray(state.cookies) ? state.cookies.length : 0,
      savedAt: row.updatedAt.toISOString(),
    });
  }
  return entries;
}

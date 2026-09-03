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

export function cookiesToStorageState(cookies: Cookie[]): StorageState {
  return {
    cookies: cookies.map((c) => ({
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
  const state = cookiesToStorageState(cookies);
  await putSession(tenantOf(env), domain, state);
  return { domain, cookieCount: state.cookies.length };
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
/**
 * The stored session for a host, or null when none is saved.
 *
 * Backs `authDomain` on hypercrawl_browser_open, so the stateful browser
 * surface can run logged in. Until this existed, sessions served `crawl`,
 * `agent` and `apply` but not the multi-step browser tools — which is the one
 * place a login is most obviously needed, since filling and submitting a form
 * behind a login is exactly what those tools are for.
 */
export async function authLoad(
  env: Env,
  domain: string,
): Promise<{ cookies?: unknown[]; origins?: unknown[] } | null> {
  return getSession(tenantOf(env), domain);
}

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

import { mkdir, writeFile } from "node:fs/promises";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "@hypercrawl/shared";
import { startBridgeServer, type Cookie } from "@hypercrawl/bridge";

type Env = Record<string, string | undefined>;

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

export interface StorageState {
  cookies: StorageStateCookie[];
  origins: never[];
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

export interface AuthSaveOpts {
  pullCookies?: (domain: string) => Promise<Cookie[]>;
}

export interface AuthSaveResult {
  domain: string;
  path: string;
  cookieCount: number;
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

export async function authSave(env: Env, domain: string, opts: AuthSaveOpts = {}): Promise<AuthSaveResult> {
  const cfg = loadConfig(env);
  const pull = opts.pullCookies ?? ((d: string) => pullViaBridge(env, d));
  const cookies = await pull(domain);
  const state = cookiesToStorageState(cookies);
  const sessionsDir = join(cfg.dataDir, "sessions");
  await mkdir(sessionsDir, { recursive: true });
  const path = join(sessionsDir, `${domain}.json`);
  await writeFile(path, JSON.stringify(state, null, 2), "utf8");
  return { domain, path, cookieCount: state.cookies.length };
}

export interface AuthListEntry {
  domain: string;
  cookieCount: number;
  savedAt: string;
}

/**
 * Load a session saved locally by `auth save` from
 * `<dataDir>/sessions/<domain>.json`. Returns null when no session exists for
 * the domain so callers can fall back to a plain unauthed crawl. The on-disk
 * shape is a Playwright storageState (written by authSave/cookiesToStorageState).
 */
export function loadLocalSession(env: Env, domain: string): StorageState | null {
  const cfg = loadConfig(env);
  const path = join(cfg.dataDir, "sessions", `${domain}.json`);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as StorageState;
}

export function authList(env: Env): AuthListEntry[] {
  const cfg = loadConfig(env);
  const sessionsDir = join(cfg.dataDir, "sessions");
  if (!existsSync(sessionsDir)) return [];
  const entries: AuthListEntry[] = [];
  for (const file of readdirSync(sessionsDir)) {
    if (!file.endsWith(".json")) continue;
    const full = join(sessionsDir, file);
    const raw = JSON.parse(readFileSync(full, "utf8")) as StorageState;
    entries.push({
      domain: file.slice(0, -".json".length),
      cookieCount: Array.isArray(raw.cookies) ? raw.cookies.length : 0,
      savedAt: statSync(full).mtime.toISOString(),
    });
  }
  return entries;
}

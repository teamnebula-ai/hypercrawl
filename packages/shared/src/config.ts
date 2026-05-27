import { homedir } from "node:os";
import { join } from "node:path";

export interface HyperCrawlConfig {
  dataDir: string;
  dbPath: string;
  wsPort: number;
  cookieSyncTtlMs: number;
  hasAnthropicKey: boolean;
  logLevel: string;
}

type Env = Record<string, string | undefined>;

function pick(env: Env, ...keys: string[]): string | undefined {
  for (const k of keys) if (env[k]) return env[k];
  return undefined;
}

export function loadConfig(env: Env = process.env): HyperCrawlConfig {
  const dataDir = pick(env, "HYPERCRAWL_DATA_DIR", "GHOST_DATA_DIR") ?? join(homedir(), ".hypercrawl");
  return {
    dataDir,
    dbPath: join(dataDir, "registry.db"),
    wsPort: Number(pick(env, "HYPERCRAWL_WS_PORT", "GHOST_WS_PORT") ?? 9867),
    cookieSyncTtlMs: Number(pick(env, "HYPERCRAWL_COOKIE_SYNC_TTL", "GHOST_COOKIE_SYNC_TTL") ?? 300000),
    hasAnthropicKey: Boolean(env.ANTHROPIC_API_KEY),
    logLevel: pick(env, "HYPERCRAWL_LOG_LEVEL", "GHOST_LOG_LEVEL") ?? "info",
  };
}

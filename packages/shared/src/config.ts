import { homedir } from "node:os";
import { join } from "node:path";

export type LlmProvider = "anthropic" | "hermes" | "auto";

export interface HyperCrawlConfig {
  dataDir: string;
  dbPath: string;
  wsPort: number;
  cookieSyncTtlMs: number;
  hasAnthropicKey: boolean;
  logLevel: string;
  llmProvider: LlmProvider;
  hermesLlmUrl?: string;
  hermesLlmToken?: string;
  hermesLlmModel?: string;
}

type Env = Record<string, string | undefined>;

const LLM_PROVIDERS = ["anthropic", "hermes", "auto"] as const;

// Mirror the pickNum finiteness guard for the provider enum: an env value that
// isn't one of the exact allowed strings (a typo, "claude", "openai", "") must
// NOT leak downstream, where it would silently disable both backends. Fall back
// to the documented default ("anthropic") on any unrecognized value.
function pickProvider(env: Env, fallback: LlmProvider, ...keys: string[]): LlmProvider {
  const raw = pick(env, ...keys);
  if (raw === undefined) return fallback;
  return (LLM_PROVIDERS as readonly string[]).includes(raw) ? (raw as LlmProvider) : fallback;
}

function pick(env: Env, ...keys: string[]): string | undefined {
  for (const k of keys) if (env[k]) return env[k];
  return undefined;
}

// Numeric env vars need a finiteness guard, not just `?? default`: `Number()`
// returns NaN for a non-numeric string (a typo, a trailing comment, "5m"), and
// `??` only substitutes the default for `undefined`. A NaN would otherwise leak
// downstream (e.g. `new WebSocketServer({ port: NaN })`, which Node coerces to a
// random ephemeral port). Fall back to the default on a missing OR non-finite
// value; a genuine number still wins.
function pickNum(env: Env, fallback: number, ...keys: string[]): number {
  const raw = pick(env, ...keys);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export function loadConfig(env: Env = process.env): HyperCrawlConfig {
  const dataDir = pick(env, "HYPERCRAWL_DATA_DIR", "GHOST_DATA_DIR") ?? join(homedir(), ".hypercrawl");
  return {
    dataDir,
    dbPath: join(dataDir, "registry.db"),
    wsPort: pickNum(env, 9867, "HYPERCRAWL_WS_PORT", "GHOST_WS_PORT"),
    cookieSyncTtlMs: pickNum(env, 300000, "HYPERCRAWL_COOKIE_SYNC_TTL", "GHOST_COOKIE_SYNC_TTL"),
    hasAnthropicKey: Boolean(env.ANTHROPIC_API_KEY),
    logLevel: pick(env, "HYPERCRAWL_LOG_LEVEL", "GHOST_LOG_LEVEL") ?? "info",
    llmProvider: pickProvider(env, "anthropic", "HYPERCRAWL_LLM_PROVIDER"),
    hermesLlmUrl: pick(env, "HERMES_LLM_URL"),
    hermesLlmToken: pick(env, "HERMES_LLM_TOKEN"),
    hermesLlmModel: pick(env, "HERMES_LLM_MODEL"),
  };
}

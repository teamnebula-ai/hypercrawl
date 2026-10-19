import { homedir } from "node:os";
import { join } from "node:path";

export type LlmProvider = "anthropic" | "hermes" | "auto" | "cursor";

export interface HyperCrawlConfig {
  dataDir: string;
  dbPath: string;
  wsPort: number;
  wsHost: string;
  cookieSyncTtlMs: number;
  hasAnthropicKey: boolean;
  logLevel: string;
  llmProvider: LlmProvider;
  hermesLlmUrl?: string;
  hermesLlmToken?: string;
  hermesLlmModel?: string;
}

type Env = Record<string, string | undefined>;

const LLM_PROVIDERS = ["anthropic", "hermes", "auto", "cursor"] as const;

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

// A bindable TCP port is an INTEGER in [1, 65535]. The pickNum finiteness guard is
// NECESSARY but INSUFFICIENT for a PORT: port 0 is the canonical "let the OS pick a
// RANDOM ephemeral port" — the exact silent misbinding the NaN guard above exists to
// prevent (it even names `new WebSocketServer({ port: NaN })`) — and negatives,
// fractionals, and out-of-range values (>65535) are never bindable. All are FINITE,
// so pickNum waves them straight through into the bridge's `new WebSocketServer({
// port })`, which then binds a random port (0) or throws a raw RangeError (out of
// range). Mirrors cli/commands.ts's isValidPort (that guards the HTTP listen port;
// this guards the WS bridge port through the identical range check).
function isValidPort(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

// Like pickNum but for a PORT: a missing OR non-numeric OR finite-but-invalid-port
// value falls back to the default (env-var policy — a bad value must never silently
// bind a random/out-of-range port), while a genuine in-range port wins. Number()
// tolerates surrounding whitespace, so a padded " 9000 " still parses.
function pickPort(env: Env, fallback: number, ...keys: string[]): number {
  const raw = pick(env, ...keys);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return isValidPort(n) ? n : fallback;
}

export function loadConfig(env: Env = process.env): HyperCrawlConfig {
  const dataDir = pick(env, "HYPERCRAWL_DATA_DIR", "GHOST_DATA_DIR") ?? join(homedir(), ".hypercrawl");
  return {
    dataDir,
    dbPath: join(dataDir, "registry.db"),
    wsPort: pickPort(env, 9867, "HYPERCRAWL_WS_PORT", "GHOST_WS_PORT"),
    wsHost: pick(env, "HYPERCRAWL_WS_HOST", "GHOST_WS_HOST") ?? "127.0.0.1",
    cookieSyncTtlMs: pickNum(env, 300000, "HYPERCRAWL_COOKIE_SYNC_TTL", "GHOST_COOKIE_SYNC_TTL"),
    hasAnthropicKey: Boolean(env.ANTHROPIC_API_KEY),
    logLevel: pick(env, "HYPERCRAWL_LOG_LEVEL", "GHOST_LOG_LEVEL") ?? "info",
    llmProvider: pickProvider(env, "anthropic", "HYPERCRAWL_LLM_PROVIDER"),
    hermesLlmUrl: pick(env, "HERMES_LLM_URL"),
    hermesLlmToken: pick(env, "HERMES_LLM_TOKEN"),
    hermesLlmModel: pick(env, "HERMES_LLM_MODEL"),
  };
}

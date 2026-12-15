/**
 * The one description of every environment variable HyperCrawl reads.
 *
 * `ENV_VARS` is the schema: name, value type (a zod schema over the raw string),
 * documented default, group, secret flag, description and deprecated aliases.
 * `loadEnvConfig(env)` parses an environment against it and collects every
 * problem instead of throwing on the first; `describeConfig()` feeds the
 * generated `.env.example` and `docs/CONFIG.md` (scripts/gen-env-example.ts).
 *
 * `config-schema.test.ts` scans the source tree for env reads and fails on any
 * name that is not declared here, so a new variable lands with its docs.
 *
 * Call sites in other packages still read `process.env` directly; this module is
 * the contract they are checked against, not (yet) the only reader.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

type Env = Record<string, string | undefined>;

// ---------------------------------------------------------------------------
// Value types. Every builder takes the raw (trimmed, non-empty) string.
// ---------------------------------------------------------------------------

const TRUE_WORDS = new Set(["1", "true", "yes", "on"]);
const FALSE_WORDS = new Set(["0", "false", "no", "off"]);

/** A 0/1 flag (true/false/yes/no/on/off accepted). */
function flag(fallback: boolean) {
  return z
    .string()
    .refine((v) => TRUE_WORDS.has(v.toLowerCase()) || FALSE_WORDS.has(v.toLowerCase()), {
      message: "expected 0 or 1",
    })
    .transform((v) => TRUE_WORDS.has(v.toLowerCase()))
    .optional()
    .transform((v) => v ?? fallback);
}

/**
 * Humanize setting: auto | off | light | full. auto (the default) picks a profile per
 * action. The user-facing names are aliases: fast = off, careful = light, safe = full.
 * Back-compat with the old 0/1 flag: the false words (0, off, false, no) are off and the
 * true words (1, true, yes, on) are light.
 */
const HUMANIZE_ALIASES: Record<string, "off" | "light" | "full"> = { fast: "off", careful: "light", safe: "full" };
function humanizeProfile() {
  return z
    .string()
    .transform((v) => v.trim().toLowerCase())
    .refine((v) => v === "auto" || v === "light" || v === "full" || v in HUMANIZE_ALIASES || TRUE_WORDS.has(v) || FALSE_WORDS.has(v), {
      message: "expected auto | off | light | full (or fast / careful / safe, 0 / 1)",
    })
    .transform((v): "auto" | "off" | "light" | "full" =>
      v === "auto" || v === "light" || v === "full" ? v : (HUMANIZE_ALIASES[v] ?? (FALSE_WORDS.has(v) ? "off" : "light")))
    .optional()
    .transform((v): "auto" | "off" | "light" | "full" => v ?? "auto");
}

function presence() {
  return z
    .string()
    .optional()
    .transform((v) => v !== undefined);
}

function numberOf(opts: { int?: boolean; min?: number; max?: number; allowInfinity?: boolean }) {
  return z.string().transform((raw, ctx) => {
    const n = Number(raw);
    const okFinite = Number.isFinite(n) || (opts.allowInfinity && n === Infinity);
    if (!okFinite || Number.isNaN(n)) {
      ctx.addIssue({ code: "custom", message: "expected a number" });
      return z.NEVER;
    }
    if (opts.int && !Number.isInteger(n) && n !== Infinity) {
      ctx.addIssue({ code: "custom", message: "expected an integer" });
      return z.NEVER;
    }
    if (opts.min !== undefined && n < opts.min) {
      ctx.addIssue({ code: "custom", message: `expected >= ${opts.min}` });
      return z.NEVER;
    }
    if (opts.max !== undefined && n > opts.max) {
      ctx.addIssue({ code: "custom", message: `expected <= ${opts.max}` });
      return z.NEVER;
    }
    return n;
  });
}

function int(fallback: number, min = 0, max?: number) {
  return numberOf({ int: true, min, max }).optional().transform((v) => v ?? fallback);
}
function intOpt(min = 0, max?: number) {
  return numberOf({ int: true, min, max }).optional();
}
function num(fallback: number, min = 0, max?: number, allowInfinity = false) {
  return numberOf({ min, max, allowInfinity }).optional().transform((v) => v ?? fallback);
}
function port(fallback: number) {
  return int(fallback, 1, 65535);
}
function portOpt() {
  return intOpt(1, 65535);
}
function str() {
  return z.string().optional();
}
function strDefault(fallback: string) {
  return z.string().optional().transform((v) => v ?? fallback);
}
function oneOf<const T extends readonly [string, ...string[]]>(values: T, fallback: T[number]) {
  return z.enum(values).optional().transform((v) => v ?? fallback);
}
function oneOfOpt<const T extends readonly [string, ...string[]]>(values: T) {
  return z.enum(values).optional();
}
function isUrl(v: string, protocols?: readonly string[]): boolean {
  try {
    const u = new URL(v);
    return protocols ? protocols.includes(u.protocol) : true;
  } catch {
    return false;
  }
}
function url(protocols?: readonly string[]) {
  return z
    .string()
    .refine((v) => isUrl(v, protocols), {
      message: protocols ? `expected a ${protocols.map((p) => p.replace(":", "")).join("/")} URL` : "expected a URL",
    })
    .optional();
}
const HTTP = ["http:", "https:"] as const;
const PROXY = ["http:", "https:", "socks5:", "socks4:", "socks:"] as const;
const POSTGRES = ["postgres:", "postgresql:"] as const;
function list() {
  return z
    .string()
    .optional()
    .transform((v) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean));
}
/** A comma list with a default when unset; "none" (or off) clears it. */
function listDefault(fallback: readonly string[]) {
  return z
    .string()
    .optional()
    .transform((v) =>
      v === undefined ? [...fallback] : ["none", "off"].includes(v.trim().toLowerCase()) ? [] : v.split(",").map((s) => s.trim()).filter(Boolean));
}
function proxyList() {
  return z
    .string()
    .refine((v) => v.split(",").map((s) => s.trim()).filter(Boolean).every((s) => isUrl(s, PROXY)), {
      message: "expected a comma-separated list of proxy URLs",
    })
    .optional()
    .transform((v) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean));
}
function absPath() {
  return z
    .string()
    .refine((v) => v.startsWith("/") || /^[A-Za-z]:[\\/]/.test(v), { message: "expected an absolute path" })
    .optional();
}
/** 32-byte key as 64 hex chars or base64. */
function key32() {
  return z
    .string()
    .refine(
      (v) => /^[0-9a-fA-F]{64}$/.test(v) || (/^[A-Za-z0-9+/_-]+={0,2}$/.test(v) && Buffer.from(v, "base64").length === 32),
      { message: "expected a 32-byte key (64 hex chars or base64)" },
    )
    .optional();
}

// ---------------------------------------------------------------------------
// The schema.
// ---------------------------------------------------------------------------

export const CONFIG_GROUPS = {
  core: "Core",
  server: "HTTP server",
  scale: "Scale, replicas and quotas",
  auth: "Authentication",
  llm: "LLM providers",
  browser: "Browser",
  profiles: "Browser profiles",
  proxy: "Proxies",
  antibot: "Anti-bot and unblocking",
  crawl: "Crawl behaviour",
  search: "Search",
  cache: "Caches",
  db: "Database",
  bridge: "Extension bridge",
  egress: "Egress and host policy",
  platforms: "Platform integrations",
  collector: "Remote collector",
  cloud: "Cloud secrets",
  deploy: "Deployment scripts",
  bench: "Benchmarks and live tests",
} as const;

export type ConfigGroup = keyof typeof CONFIG_GROUPS;

export interface EnvVarSpec<S extends z.ZodType = z.ZodType> {
  group: ConfigGroup;
  /** Parses the trimmed raw value (undefined when unset or blank). */
  schema: S;
  description: string;
  /** Documented default, as an operator would write it. Omit when there is none. */
  default?: string;
  /** Example value for .env.example (never a real credential). */
  example?: string;
  /** Holds a credential: never print the value, only set/unset and length. */
  secret?: boolean;
  /** Older names still read as a fallback; setting one produces a deprecation warning. */
  aliases?: readonly string[];
  /** An explicitly empty value is meaningful (e.g. "disable"), so "" is passed through. */
  emptyIsValue?: boolean;
}

function v<S extends z.ZodType>(spec: EnvVarSpec<S>): EnvVarSpec<S> {
  return spec;
}

export const ENV_VARS = {
  // ---- core
  HYPERCRAWL_DATA_DIR: v({ group: "core", schema: str(), default: "~/.hypercrawl", description: "Directory for local state (registry, sessions, caches)." }),
  HYPERCRAWL_TENANT_ID: v({ group: "core", schema: strDefault("local"), default: "local", description: "Tenant id for CLI and self-host operations." }),
  HYPERCRAWL_ROUTER: v({ group: "core", schema: oneOf(["v0", "v1"] as const, "v0"), default: "v0", description: "Route chooser (@hypercrawl/router). v0: cheapest candidate with >= 95% success over HYPERCRAWL_ROUTER_MIN_RUNS recent runs. v1: Thompson sampling with a cost-aware reward." }),
  HYPERCRAWL_ROUTER_MIN_RUNS: v({ group: "core", schema: int(10, 1), default: "10", description: "Recent runs a route needs before router v0 trusts its success rate." }),
  HYPERCRAWL_ROUTER_LAMBDA: v({ group: "core", schema: num(1, 0), default: "1", description: "Router v1 cost weight: reward = success - lambda * USD / 0.10. 0 ignores cost." }),
  HYPERCRAWL_ROUTER_LOG: v({ group: "core", schema: oneOf(["auto", "memory", "postgres", "off"] as const, "auto"), default: "auto", description: "Where the router request log (one row per read/data verb call: features, route, outcome, latency, USD) is kept. auto uses Postgres (route_requests) when APP_DATABASE_URL or DATABASE_URL is set, else process memory." }),
  HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS: v({ group: "core", schema: num(30, 0), default: "30", description: "Days of router request-log rows to keep. After a logged call, the tenant's older rows are deleted (at most once an hour per tenant). 0 keeps them forever." }),
  HYPERCRAWL_LOG_LEVEL: v({ group: "core", schema: oneOf(["debug", "info", "warn", "error"], "info"), default: "info", description: "Log verbosity." }),
  HYPERCRAWL_DEBUG_ERRORS: v({ group: "core", schema: flag(false), default: "0", description: "Print full stack traces for CLI failures." }),
  HYPERCRAWL_UPLOAD_ROOT: v({ group: "core", schema: absPath(), description: "Absolute directory the agent may upload files from. Unset disables uploads." }),
  HYPERCRAWL_TOOLSETS: v({ group: "core", schema: strDefault("verbs"), default: "verbs", example: "verbs,crawl", description: "Comma-separated MCP toolsets to register; `all` registers every tool. Default is the 8 verbs (hypercrawl_read/data/act/find/session/watch/runs/status); set `legacy` (or `core`, `crawl`, ...) to get the pre-Phase 7 tool names back." }),
  HYPERCRAWL_EVALUATE: v({ group: "core", schema: flag(false), default: "0", description: "Enable the arbitrary-JavaScript evaluate browser tool. Keep off on shared servers." }),
  HYPERCRAWL_SNAPSHOT: v({ group: "core", schema: flag(false), default: "0", description: "Experimental, opt-in: hypercrawl_read format=snapshot (a compact accessibility tree with @refs) and hypercrawl_act action=observe / action=step (one ref-based step at a time in an open browser session, irreversible steps need confirm:true). Off: tool schemas and behaviour are unchanged." }),
  HYPERCRAWL_EVENT_RING: v({ group: "core", schema: int(500, 1), default: "500", description: "Per-tenant event and session-notice ring size." }),
  HYPERCRAWL_RUNS_ENABLED: v({ group: "core", schema: flag(false), default: "0", description: "Start background run workers in `serve` (needs DATABASE_URL and APP_DATABASE_URL)." }),
  HYPERCRAWL_ACQUIRE_MAX_USD: v({ group: "core", schema: num(0.5, 0, undefined, true), default: "0.5", description: "Default per-acquire spend cap in USD when the caller sets none. `Infinity` disables the cap." }),
  HYPERCRAWL_LEARNING: v({ group: "core", schema: flag(true), default: "1", description: "Learn and reuse API replays and extractors per host and page pattern, so repeat runs start at the cheapest rung known to work. Set 0 to turn learning off (routing stats are still recorded)." }),
  HYPERCRAWL_LEARN_SETTLE_MAX_MS: v({ group: "core", schema: int(6000, 0, 60000), default: "6000", description: "Cap (ms) on the learning pass's settle after page load. Pages that look like single-page apps are held until network and DOM go quiet so late data requests are recorded; static pages are not held at all." }),
  HYPERCRAWL_DATA_RELEVANCE: v({ group: "core", schema: flag(true), default: "1", description: "Require extracted records to be relevant to the request. 0 restores the old any-record behaviour." }),
  HYPERCRAWL_DATA_TEXT_VERIFIED: v({ group: "core", schema: flag(true), default: "1", description: "Let a data request with a needle succeed from the page's main text when no structured data (API replay, hydration, JSON-LD) carries it. The needle must be a whole-token match in main content on a page that is not blocked, a soft 404, a login wall or an empty app shell. The result is marked `text-verified` with a lower confidence. 0 restores structured-data-only success." }),
  HYPERCRAWL_HEAL_MIN_CONFIDENCE: v({ group: "core", schema: num(0.7, 0, 1), default: "0.7", description: "Minimum confidence for a self-healed extractor to be accepted. 0 disables the floor." }),
  HYPERCRAWL_STRUCTURE_REUSE: v({ group: "core", schema: flag(true), default: "1", description: "Check a stored extract tool's DOM structure fingerprint before running it on a revisit: and report reuse / heal / regenerate in the extract result (advisory; the tool always runs). 0 restores the behaviour before structure checks: no check, no metadata." }),
  HYPERCRAWL_READ_SCRIPTS: v({ group: "core", schema: flag(true), default: "1", description: "Read scripts: after the first hydration win on a host and page pattern whose data is in the plain HTML, store a recipe and answer later pages of that pattern from one plain fetch (no browser), after a DOM structure check and the same checks the ladder uses. A recipe that misses twice in a row (fails its checks or no longer fits the page) is dropped and relearned. Needs learning on and fetch first. 0 turns recipes off." }),
  HYPERCRAWL_CONTENT_WAIT: v({ group: "core", schema: flag(false), default: "0", description: "Content wait: before capturing a rendered page whose body is empty or still an app shell, poll the main region's visible text until it settles or HYPERCRAWL_CONTENT_WAIT_MS passes. Off by default; it missed its bar in the Phase 9 test." }),
  HYPERCRAWL_CONTENT_WAIT_MS: v({ group: "core", schema: int(8000, 0), default: "8000", description: "Longest content wait in ms when HYPERCRAWL_CONTENT_WAIT is on." }),

  // ---- server
  HYPERCRAWL_HTTP_HOST: v({ group: "server", schema: strDefault("127.0.0.1"), default: "127.0.0.1", description: "Interface the HTTP transport binds to." }),
  HYPERCRAWL_HTTP_PORT: v({ group: "server", schema: portOpt(), example: "8787", description: "Port for the HTTP transport." }),
  HYPERCRAWL_PUBLIC_URL: v({ group: "server", schema: url(HTTP), example: "https://crawl.example.com", description: "Public base URL of this server. Its host is allowed by the Host check and used for OAuth and links." }),
  HYPERCRAWL_DOMAIN: v({ group: "server", schema: str(), description: "Public hostname, used as https://<domain> when HYPERCRAWL_PUBLIC_URL is unset." }),
  HYPERCRAWL_ALLOWED_HOSTS: v({ group: "server", schema: list(), description: "Extra Host header values to accept (comma-separated). `*` disables the Host check." }),
  HYPERCRAWL_MAX_SESSIONS: v({ group: "server", schema: int(4, 1), default: "4", description: "Maximum concurrent interactive browser sessions." }),
  HYPERCRAWL_QUOTA_REQUESTS_PER_MINUTE: v({ group: "scale", schema: int(0, 0), default: "0", description: "Default per-tenant request rate (token bucket refill per minute) for HTTP MCP, /v1 and stdio tool calls. 0 disables the limit." }),
  HYPERCRAWL_QUOTA_BURST: v({ group: "scale", schema: intOpt(0), description: "Default token bucket capacity. Unset uses the requests/minute value." }),
  HYPERCRAWL_QUOTA_BROWSER_CONTEXTS: v({ group: "scale", schema: int(0, 0), default: "0", description: "Default per-tenant limit on concurrent browser contexts across all replicas (rendered fetches, interactive sessions, agent, apply and account browsers). Shared through Postgres when DATABASE_URL is set. 0 disables the limit." }),
  HYPERCRAWL_QUOTA_USD_PER_DAY: v({ group: "scale", schema: num(0, 0), default: "0", description: "Default per-tenant spend cap per UTC day in USD (acquire spend plus async run cost). 0 disables the cap." }),
  HYPERCRAWL_QUOTA_OVERRIDES: v({ group: "scale", schema: str(), example: '{"acme":{"requestsPerMinute":600,"usdPerDay":25}}', description: "JSON map of tenant id to quota overrides (requestsPerMinute, burst, maxBrowserContexts, usdPerDay). A hypercrawl.tenant_quotas row takes precedence." }),
  HYPERCRAWL_QUOTA_CONTEXT_LEASE_MS: v({ group: "scale", schema: int(60000, 1000), default: "60000", description: "Lease length of one browser-context slot in the shared quota store. Open contexts are renewed every third of it; a crashed replica's slots free once it passes." }),
  HYPERCRAWL_QUOTA_CONTEXT_WAIT_MS: v({ group: "scale", schema: int(10000, 0), default: "10000", description: "How long a rendered fetch, agent, apply or account browser waits for a free browser-context slot before failing with a quota error." }),
  HYPERCRAWL_QUOTA_STORE: v({ group: "scale", schema: oneOf(["auto", "memory", "postgres"] as const, "auto"), default: "auto", description: "Where request buckets and daily spend live. auto uses Postgres when DATABASE_URL is set (correct across replicas), else process memory." }),
  HYPERCRAWL_SESSION_STORE: v({ group: "scale", schema: oneOf(["auto", "memory", "postgres"] as const, "auto"), default: "auto", description: "Where MCP browser-session ownership is recorded. auto uses Postgres when DATABASE_URL is set, else process memory (single replica)." }),
  HYPERCRAWL_REPLICA_URL: v({ group: "scale", schema: url(HTTP), example: "http://10.0.0.12:8080", description: "This replica's internal base URL. Other replicas forward requests for browser sessions this replica owns to it. Unset uses http://<bind host>:<port>." }),
  HYPERCRAWL_REPLICA_SECRET: v({ group: "scale", schema: str(), secret: true, description: "Shared secret replicas attach to forwarded requests so the owner does not count them against quotas twice." }),

  // ---- auth
  HYPERCRAWL_AUTH_DISABLED: v({ group: "auth", schema: flag(false), default: "0", description: "Disable auth for loopback callers only. Remote peers still need credentials." }),
  HYPERCRAWL_MCP_TOKEN: v({ group: "auth", schema: str(), secret: true, description: "Shared bearer token accepted by the MCP endpoint." }),
  HYPERCRAWL_REST_TOKEN: v({ group: "auth", schema: str(), secret: true, description: "Bearer token for the legacy REST endpoints." }),
  HYPERCRAWL_API_KEY: v({ group: "auth", schema: str(), secret: true, description: "Client-side `hc_` API key used by CLI commands that talk to a remote server (`--remote`)." }),
  HYPERCRAWL_OAUTH_ENABLED: v({ group: "auth", schema: flag(false), default: "0", description: "Enable MCP OAuth (needs HYPERCRAWL_PUBLIC_URL, HYPERCRAWL_OAUTH_SECRET and DATABASE_URL)." }),
  HYPERCRAWL_OAUTH_SECRET: v({ group: "auth", schema: z.string().min(32, "expected at least 32 characters").optional(), secret: true, description: "Signing secret for OAuth state, at least 32 characters." }),

  HYPERCRAWL_PROVISIONING_TOKEN: v({ group: "auth", schema: str(), secret: true, description: "Token NEBOS presents to /internal/mcp-credentials to provision personal broker keys." }),
  HYPERCRAWL_NEBOS_AUTHORIZATION_URL: v({ group: "auth", schema: url(HTTP), description: "NEBOS endpoint that confirms a broker key's owner is still authorized." }),
  HYPERCRAWL_FIREBASE_API_KEY: v({ group: "auth", schema: str(), secret: true, description: "Firebase web API key used by `hypercrawl auth token` to mint an ID token." }),
  HYPERCRAWL_AUTH_EMAIL: v({ group: "auth", schema: str(), description: "Firebase account email for `hypercrawl auth token`." }),
  HYPERCRAWL_AUTH_PASSWORD: v({ group: "auth", schema: str(), secret: true, description: "Firebase account password for `hypercrawl auth token`." }),

  // ---- llm
  JEV_OPENROUTER_API_KEY: v({ group: "llm", schema: str(), secret: true, description: "OpenRouter key for JEV decisions (SERP relevance, browser checkpoint, residential and X read routing)." }),
  HYPERCRAWL_JEV_RELEVANCE: v({ group: "llm", schema: flag(false), default: "0", description: "Ask JEV to classify ambiguous SERP result sets (needs JEV_OPENROUTER_API_KEY)." }),
  HYPERCRAWL_JEV_BROWSER_CHECKPOINT: v({ group: "llm", schema: flag(false), default: "0", description: "Advisory JEV checkpoint in the visual browser loops (needs JEV_OPENROUTER_API_KEY)." }),
  HYPERCRAWL_LLM: v({ group: "llm", schema: flag(false), default: "0", description: "Enable the LLM rungs (DOM agent, SoM, vision, tool generation). Off by default; when on they also need a model credential. A key alone no longer turns them on." }),
  HYPERCRAWL_LLM_PROVIDER: v({ group: "llm", schema: oneOf(["anthropic", "hermes", "auto", "cursor"], "anthropic"), default: "anthropic", description: "LLM backend for tool generation and agents: anthropic, hermes, auto (Hermes then fallback) or cursor." }),
  ANTHROPIC_API_KEY: v({ group: "llm", schema: str(), secret: true, description: "Anthropic API key for tool generation and the agent tiers." }),
  HERMES_LLM_URL: v({ group: "llm", schema: url(HTTP), description: "Base URL of a Hermes-compatible LLM endpoint." }),
  HERMES_LLM_TOKEN: v({ group: "llm", schema: str(), secret: true, description: "Bearer token for HERMES_LLM_URL." }),
  HERMES_LLM_MODEL: v({ group: "llm", schema: str(), description: "Model name sent to the Hermes endpoint." }),
  HERMES_LLM_API: v({ group: "llm", schema: oneOf(["native", "openai"], "native"), default: "native", description: "Request shape for the Hermes endpoint: native or openai." }),
  HYPERCRAWL_CURSOR_BIN: v({ group: "llm", schema: str(), description: "Path to the Cursor agent binary (HYPERCRAWL_LLM_PROVIDER=cursor)." }),
  HYPERCRAWL_CURSOR_MODEL: v({ group: "llm", schema: str(), description: "Model passed to the Cursor agent." }),
  CURSOR_API_KEY: v({ group: "llm", schema: str(), secret: true, description: "API key for the Cursor agent." }),
  HYPERCRAWL_VISION_PROVIDER: v({ group: "llm", schema: oneOfOpt(["anthropic", "claude-cli", "hermes", "shim"]), description: "Pin the vision (computer-use) backend. Unset follows HYPERCRAWL_LLM_PROVIDER." }),
  HYPERCRAWL_VISION_CLI_MODEL: v({ group: "llm", schema: str(), description: "Model for the claude-cli vision backend." }),

  // ---- browser
  HYPERCRAWL_BACKEND: v({ group: "browser", schema: oneOf(["playwright", "puppeteer"], "playwright"), default: "playwright", description: "Browser automation backend." }),
  HYPERCRAWL_STEALTH: v({ group: "browser", schema: flag(true), default: "1", description: "Inject stealth patches before page scripts run." }),
  HYPERCRAWL_STEALTH_PATCHES: v({ group: "browser", schema: oneOf(["minimal", "legacy"], "minimal"), default: "minimal", description: "Stealth init-script set: minimal (native switches and context options, measured fewer detector flags) or legacy (the full JS getter/wrapper set, for comparison)." }),
  HYPERCRAWL_HEADLESS_MODE: v({ group: "browser", schema: oneOf(["new", "auto", "shell"], "new"), default: "new", description: "Headless build: new (full Chromium in new headless mode when installed, else the shell), auto (chromium-headless-shell for anonymous crawls, full Chromium for account and session browsers) or shell (chromium-headless-shell everywhere)." }),
  HYPERCRAWL_BROWSER_REUSE: v({ group: "browser", schema: flag(true), default: "1", description: "Reuse pooled browsers across requests." }),
  HYPERCRAWL_BROWSER_MAX_CONCURRENCY: v({ group: "browser", schema: intOpt(1), default: "clamp(cpus, 2, 6)", description: "Maximum concurrent pooled browsers." }),
  HYPERCRAWL_BROWSER_MAX_USES: v({ group: "browser", schema: int(20, 1), default: "20", description: "Leases per pooled browser before it is recycled." }),
  HYPERCRAWL_BROWSER_NOSANDBOX: v({ group: "browser", schema: presence(), description: "Any non-empty value launches Chromium with --no-sandbox (containers without user namespaces)." }),
  HYPERCRAWL_BLOCK_RESOURCES: v({ group: "browser", schema: list(), example: "image,font,media", description: "Resource types to block during page loads (comma-separated)." }),
  PUPPETEER_EXECUTABLE_PATH: v({ group: "browser", schema: absPath(), description: "Chromium binary for the Puppeteer backend." }),
  HYPERCRAWL_BROWSER_CDP: v({ group: "browser", schema: url(["http:", "https:", "ws:", "wss:"]), description: "Attach to an existing browser over CDP instead of launching one." }),
  HYPERCRAWL_BROWSER_CDP_HOST: v({ group: "browser", schema: strDefault("127.0.0.1"), default: "127.0.0.1", description: "Loopback host the persistent browser exposes CDP on." }),
  HYPERCRAWL_BROWSER_CDP_PORT: v({ group: "browser", schema: portOpt(), description: "CDP port for the persistent browser." }),
  HYPERCRAWL_BROWSER_DISPLAY: v({ group: "browser", schema: str(), description: "X display for a headed persistent browser." }),
  HYPERCRAWL_BROWSER_EXECUTABLE_PATH: v({ group: "browser", schema: absPath(), description: "Chromium binary for the persistent browser." }),
  HYPERCRAWL_BROWSER_HEADLESS: v({ group: "browser", schema: flag(true), default: "1", description: "Run the persistent browser headless." }),
  HYPERCRAWL_BROWSER_PROFILE_DIR: v({ group: "browser", schema: absPath(), description: "Profile directory for the persistent browser (required in that mode)." }),
  HYPERCRAWL_BROWSER_PROXY: v({ group: "browser", schema: url(PROXY), secret: true, description: "Proxy for the persistent browser." }),
  HYPERCRAWL_BROWSER_PROXY_SESSION: v({ group: "browser", schema: str(), description: "Sticky proxy session id for the persistent browser (required with HYPERCRAWL_BROWSER_PROXY)." }),
  HYPERCRAWL_BROWSER_TEMP_MAX_AGE_HOURS: v({ group: "browser", schema: int(24, 1), default: "24", description: "Age after which stale browser temp directories are removed." }),
  HYPERCRAWL_HUMANIZE: v({ group: "browser", schema: humanizeProfile(), default: "auto", example: "safe", description: "Human pacing on browser drivers built with createActDriver. auto (default) picks per action: fast for anonymous reading, navigation, clicks, scrolls and typing; careful for account-bound pages and commit actions (submit, post, apply, a confirmed script); safe on HYPERCRAWL_HUMANIZE_FULL_HOSTS, on account-bound pages of HYPERCRAWL_HUMANIZE_SAFE_HOSTS, and on any host where this session saw a challenge, a 429, a pacing refusal or an action that failed to verify (sticky for the session). Hard overrides: off or fast (no pacing), light or careful (curved mouse paths to a random point, varied fast typing, short think and dwell; about 0.3 s per click), full or safe (literature-prior think time, read dwell and typing; about 2 s per action). 0 = off and 1 = light for back-compat. Plain createDriver drivers and read paths are never paced." }),
  HYPERCRAWL_HUMANIZE_ESCALATION: v({ group: "browser", schema: oneOf(["sticky", "stepwise"] as const, "sticky"), default: "sticky", example: "stepwise", description: "Under HYPERCRAWL_HUMANIZE=auto: how friction on a host changes its pacing. sticky (default) paces the host safe for the rest of the session after the first incident. stepwise raises the host one level per incident (fast, then careful, then safe), never below what the host and page already require (account-bound, HYPERCRAWL_HUMANIZE_SAFE_HOSTS, HYPERCRAWL_HUMANIZE_FULL_HOSTS, commit actions); it does not step back down." }),
  HYPERCRAWL_HUMANIZE_FULL_HOSTS: v({ group: "browser", schema: list(), example: "linkedin.com,x.com", description: "Host suffixes (comma-separated) whose actions use the full (safe) humanize profile whatever HYPERCRAWL_HUMANIZE says, unless it is off. Empty by default." }),
  HYPERCRAWL_HUMANIZE_SAFE_HOSTS: v({ group: "browser", schema: listDefault(["linkedin.com", "x.com", "twitter.com", "reddit.com", "facebook.com", "instagram.com", "tiktok.com"]), default: "linkedin.com,x.com,twitter.com,reddit.com,facebook.com,instagram.com,tiktok.com", example: "linkedin.com,x.com", description: "Under HYPERCRAWL_HUMANIZE=auto: host suffixes (comma-separated) whose account-bound pages (an account key or a saved session) use the full (safe) profile. Anonymous pages on these hosts stay fast. none clears the list." }),
  HYPERCRAWL_HUMAN_TYPO_RATE: v({ group: "browser", schema: num(0.01, 0, 0.2), default: "0.01", description: "Per-letter chance of a typo that is then erased with Backspace while humanized typing (full profile; light never makes typos)." }),
  HYPERCRAWL_HUMAN_MAX_DWELL_MS: v({ group: "browser", schema: int(5000, 0, 60000), default: "5000", description: "Cap on the read dwell before the first action on a page (the light profile is further capped at 250 ms)." }),
  HYPERCRAWL_ACTION_DAILY_CAP: v({ group: "browser", schema: int(200, 0), default: "200", description: "Clicks, typed entries, key presses, selects and uploads allowed per account per local day on paced drivers. 0 disables the cap." }),
  HYPERCRAWL_QUIET_HOURS: v({ group: "browser", schema: strDefault("23:00-07:00"), default: "23:00-07:00", description: "Local hours (HH:MM-HH:MM, owner's timezone) when paced drivers refuse actions, navigation, page scripts and downloads; off disables." }),
  HYPERCRAWL_OWNER_TIMEZONE: v({ group: "browser", schema: str(), default: "host timezone", example: "America/New_York", description: "IANA timezone used for daily action caps and quiet hours." }),
  HYPERCRAWL_ASSUME_NO_KEYRING: v({ group: "browser", schema: flag(false), default: "0", description: "Treat a local Chrome profile as written without an OS keyring when importing cookies." }),

  // ---- profiles
  HYPERCRAWL_PROFILE_DIR: v({ group: "profiles", schema: absPath(), description: "Root for persistent per-site browser profiles." }),
  HYPERCRAWL_LINKEDIN_PROFILE_DIR: v({ group: "profiles", schema: absPath(), description: "Root for the LinkedIn VM profile. Unset disables LinkedIn guided login." }),
  HYPERCRAWL_PROFILE_BUDGET_BYTES: v({ group: "profiles", schema: int(4 * 1024 ** 3, 1), default: "4294967296", description: "Disk budget for all profiles." }),
  HYPERCRAWL_PROFILE_MIN_FREE_BYTES: v({ group: "profiles", schema: int(2 * 1024 ** 3, 0), default: "2147483648", description: "Free disk to keep when evicting profiles." }),
  HYPERCRAWL_PROFILE_CACHE_CAP_BYTES: v({ group: "profiles", schema: int(150 * 1024 ** 2, 1), default: "157286400", description: "Cache size cap per profile." }),
  HYPERCRAWL_PROFILE_IDLE_EVICT_DAYS: v({ group: "profiles", schema: int(30, 1), default: "30", description: "Days of inactivity before a profile is evicted." }),

  // ---- proxy
  HYPERCRAWL_PROXY: v({ group: "proxy", schema: url(PROXY), secret: true, description: "Default egress proxy URL." }),
  HYPERCRAWL_PROXIES: v({ group: "proxy", schema: proxyList(), secret: true, description: "Rotation pool of proxy URLs (comma-separated). Wins over HYPERCRAWL_PROXY_TEMPLATE." }),
  HYPERCRAWL_PROXY_TEMPLATE: v({ group: "proxy", schema: z.string().refine((s) => s.includes("{session}"), { message: "expected a {session} placeholder" }).optional(), secret: true, description: "Proxy URL with a {session} placeholder, expanded into a pool." }),
  HYPERCRAWL_PROXY_POOL_SIZE: v({ group: "proxy", schema: int(10, 1), default: "10", description: "Pool size for HYPERCRAWL_PROXY_TEMPLATE." }),
  HYPERCRAWL_PROXY_SESSION: v({ group: "proxy", schema: str(), description: "Sticky session id applied to the default proxy." }),
  HYPERCRAWL_PROXY_HOME_GEO: v({ group: "proxy", schema: str(), example: "us/or/portland", description: "Owner home location (country[/region[/city]]) filled into {country}/{region}/{city} of an account's sticky exit when the caller gives no geo." }),
  HYPERCRAWL_PROXY_GEO_CASE: v({ group: "proxy", schema: oneOf(["lower-alnum", "lower-underscore", "lower-dash"], "lower-alnum"), default: "lower-alnum", description: "How multi-word geo values are spelled in a proxy template (newyork, new_york, new-york)." }),
  HYPERCRAWL_PROXY_BYPASS: v({ group: "proxy", schema: strDefault(".gov,.mil"), default: ".gov,.mil", emptyIsValue: true, description: "Chromium-style proxy bypass list. Empty disables bypassing." }),
  HYPERCRAWL_RESIDENTIAL_PROXY: v({ group: "proxy", schema: url(PROXY), secret: true, description: "Residential exit used to escalate soft-blocked pages." }),
  HYPERCRAWL_NATIVE_PROXY: v({ group: "proxy", schema: url(PROXY), secret: true, description: "Sticky exit for native platform capture." }),
  HYPERCRAWL_INSTAGRAM_PROXY: v({ group: "proxy", schema: url(PROXY), secret: true, description: "Pinned exit for Instagram account profiles." }),
  HYPERCRAWL_CB_FAILURE_THRESHOLD: v({ group: "proxy", schema: int(3, 1), default: "3", description: "Proxy circuit breaker: consecutive failures before an exit is benched." }),
  HYPERCRAWL_CB_RESET_MS: v({ group: "proxy", schema: int(60_000, 0), default: "60000", description: "Proxy circuit breaker: how long a benched exit stays out." }),
  HYPERCRAWL_IPROYAL_HOSTS: v({ group: "proxy", schema: list(), description: "Extra IPRoyal exits written as a bare IP or custom host (dedicated ISP proxies), comma-separated." }),
  HYPERCRAWL_IPROYAL_PAUSED: v({ group: "proxy", schema: flag(false), default: "0", description: "Refuse new jobs through IPRoyal; running ones continue." }),
  HYPERCRAWL_IPROYAL_PAUSE_FILE: v({ group: "proxy", schema: str(), description: "File whose presence pauses IPRoyal admission without a restart." }),
  HYPERCRAWL_IPROYAL_API_TOKEN: v({ group: "proxy", schema: str(), secret: true, description: "IPRoyal Residential API token for the balance check before admitting a job." }),
  HYPERCRAWL_IPROYAL_RESERVE_GB: v({ group: "proxy", schema: num(0.25, 0), default: "0.25", description: "Remaining IPRoyal balance (GB) below which new jobs are refused." }),
  HYPERCRAWL_PROXY_USD_PER_GB: v({ group: "proxy", schema: num(7, 0), default: "7", description: "Price of metered proxy traffic in USD per GB (10^9 bytes), used to price requests in the router request log." }),

  // ---- antibot
  HYPERCRAWL_BLOCK_DETECTION: v({ group: "antibot", schema: oneOf(["default", "legacy"], "default"), default: "default", description: "Block detector. `legacy` restores the old substring detector for one release." }),
  HYPERCRAWL_CAPTCHA_API_KEY: v({ group: "antibot", schema: str(), secret: true, description: "CapSolver key; arms the CAPTCHA escalation rung." }),
  HYPERCRAWL_UNBLOCKER_API_KEY: v({ group: "antibot", schema: str(), secret: true, aliases: ["UNBLOCKER_API_KEY"], description: "Managed unblocker API key; arms the unblocker rung." }),
  HYPERCRAWL_UNBLOCKER_PROVIDER: v({ group: "antibot", schema: oneOf(["scrapingbee", "brightdata", "oxylabs", "generic"], "scrapingbee"), default: "scrapingbee", description: "Managed unblocker provider." }),
  HYPERCRAWL_UNBLOCKER_ENDPOINT: v({ group: "antibot", schema: url(HTTP), description: "Endpoint for the `generic` unblocker provider." }),
  HYPERCRAWL_UNBLOCKER_ZONE: v({ group: "antibot", schema: str(), description: "Zone name (required for brightdata)." }),

  // ---- crawl
  HYPERCRAWL_CRAWL_BUDGET_MS: v({ group: "crawl", schema: int(55_000, 1), default: "55000", description: "Per-page escalation ladder time budget." }),
  HYPERCRAWL_PAGE_BUDGET_MS: v({ group: "crawl", schema: int(30_000, 0), default: "30000", description: "Overall time budget for one page across fetch, render and escalation, used when the caller sets no timeout. A page that has not answered by then ends with TIMEOUT. 0 means no page clock." }),
  HYPERCRAWL_CHALLENGE_WAIT_MS: v({ group: "crawl", schema: int(8_000, 0), default: "8000", description: "Longest wait for a self-solving JS challenge (Cloudflare, AWS WAF) to clear before the page is reported blocked." }),
  HYPERCRAWL_STATIC_BLOCK_WAIT_MS: v({ group: "crawl", schema: int(3_000, 0), default: "3000", description: "A block page that no JS challenge can clear (captcha gate, access-denied page) and that stops changing is given up on after this long." }),
  HYPERCRAWL_FETCH_FIRST: v({ group: "crawl", schema: flag(true), default: "1", description: "hypercrawl_crawl and hypercrawl_acquire try a plain HTTP fetch first (acquire: hydration, structured data and verified text run on it) and render in a browser only when the fetched page is blocked, an app shell or too thin, or no cheap rung wins. Results say which path served them (_meta.via / served). 0 always renders. Skipped when an egress proxy is configured." }),
  HYPERCRAWL_CRAWL_DELAY_MS: v({ group: "crawl", schema: intOpt(0), default: "250 (serve), 0 (library)", description: "Minimum delay between requests to one host. 0 turns it off." }),
  HYPERCRAWL_CRAWL_JITTER_MS: v({ group: "crawl", schema: intOpt(0), default: "25% of the delay", description: "Random jitter added to the per-host delay." }),
  HYPERCRAWL_DOCUMENTS: v({ group: "crawl", schema: flag(true), default: "1", description: "Fetch and extract PDF/DOCX/XLSX/PPTX (and legacy DOC/XLS/PPT) URLs as markdown on every crawl path. 0 renders them like any page." }),
  HYPERCRAWL_DOC_MAX_BYTES: v({ group: "crawl", schema: int(26_214_400, 1), default: "26214400", description: "Largest document (bytes) downloaded and parsed." }),
  HYPERCRAWL_DOC_MAX_PAGES: v({ group: "crawl", schema: int(200, 1), default: "200", description: "Most PDF pages, slides or sheets extracted from one document." }),
  HYPERCRAWL_DOC_TIMEOUT_MS: v({ group: "crawl", schema: int(20_000, 1), default: "20000", description: "Parse time budget for one document; the PDF worker is terminated past it." }),
  HYPERCRAWL_DOC_WORKER: v({ group: "crawl", schema: flag(true), default: "1", description: "Parse PDF and Office documents in a terminable worker thread (memory cap, hard timeout). 0 parses in-process under a timeout." }),
  HYPERCRAWL_DOC_OCR: v({ group: "crawl", schema: flag(false), default: "0", description: "OCR image-only (scanned) PDF pages with the optional tesseract.js package. Never downloads language data." }),
  HYPERCRAWL_DOC_OCR_MAX_PAGES: v({ group: "crawl", schema: int(20, 1), default: "20", description: "Most scanned pages OCR'd per document." }),
  HYPERCRAWL_DOC_OCR_LANG: v({ group: "crawl", schema: str(), default: "eng", description: "Tesseract language(s) for OCR, e.g. eng or eng+deu." }),
  HYPERCRAWL_DOC_OCR_LANG_PATH: v({ group: "crawl", schema: str(), description: "Directory with <lang>.traineddata(.gz) for OCR. Defaults to the installed @tesseract.js-data/<lang> package." }),

  // ---- search
  HYPERCRAWL_SEARXNG_URL: v({ group: "search", schema: url(HTTP), description: "Base URL of your SearXNG instance." }),
  HYPERCRAWL_SERPER_API_KEY: v({ group: "search", schema: str(), secret: true, description: "Serper API key for the serper search provider." }),
  HYPERCRAWL_SEARCH_BUDGET_MS: v({ group: "search", schema: int(45_000, 1), default: "45000", description: "Total time budget for one search." }),
  HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS: v({ group: "search", schema: int(20_000, 1), default: "20000", description: "Timeout per search engine." }),

  // ---- cache
  HYPERCRAWL_CACHE_TTL_MS: v({ group: "cache", schema: int(0, 0), default: "0", description: "Response cache TTL. 0 disables the cache." }),
  HYPERCRAWL_CACHE_MAX_ENTRIES: v({ group: "cache", schema: int(200, 1), default: "200", description: "Response cache size." }),
  HYPERCRAWL_EXTRACT_CACHE_TTL_MS: v({ group: "cache", schema: intOpt(0), default: "HYPERCRAWL_CACHE_TTL_MS", description: "Extract-result cache TTL." }),
  HYPERCRAWL_COOKIE_SYNC_TTL: v({ group: "cache", schema: num(300_000, 0), default: "300000", description: "How long synced cookies count as fresh, in ms." }),

  // ---- db
  DATABASE_URL: v({ group: "db", schema: url(POSTGRES), secret: true, example: "postgres://hypercrawl:change-me@localhost:5432/hypercrawl", description: "Postgres (service role) for API keys, sessions, account pool, runs and tracking." }),
  APP_DATABASE_URL: v({ group: "db", schema: url(POSTGRES), secret: true, description: "Postgres connection as the row-level-security app role." }),
  SESSION_ENC_KEY: v({ group: "db", schema: key32(), secret: true, description: "32-byte key (hex or base64) encrypting stored sessions and account secrets." }),
  HYPERCRAWL_ENC_KEYS: v({ group: "db", schema: str(), secret: true, example: "k1:<32-byte key>,k0:<old key>", description: "Encryption keyring as kid:key pairs, comma-separated. The first key encrypts; every key decrypts. SESSION_ENC_KEY is always key k0. Rotate by putting the new key first, then run npm run db:reencrypt." }),
  HYPERCRAWL_TENANCY: v({ group: "auth", schema: str(), example: "multi", description: "Set to multi to fail closed: the shared token, auth-disabled loopback access and the legacy REST token are refused, and every request needs a tenant-bound credential." }),
  HYPERCRAWL_DB_TLS_INSECURE: v({ group: "db", schema: flag(false), default: "0", description: "Skip database TLS certificate verification. Local development only; logs a warning." }),
  HYPERCRAWL_DB_CA_CERT: v({ group: "db", schema: str(), description: "PEM text of the CA that signed the database server certificate." }),
  HYPERCRAWL_DB_CA_FILE: v({ group: "db", schema: str(), description: "Path to a PEM file with the CA that signed the database server certificate." }),

  // ---- bridge
  HYPERCRAWL_WS_HOST: v({ group: "bridge", schema: strDefault("127.0.0.1"), default: "127.0.0.1", description: "Interface the extension bridge WebSocket binds to." }),
  HYPERCRAWL_WS_PORT: v({ group: "bridge", schema: port(9867), default: "9867", description: "Extension bridge WebSocket port." }),
  HYPERCRAWL_BRIDGE_TOKEN: v({ group: "bridge", schema: str(), secret: true, description: "Pairing token every bridge client must present." }),
  HYPERCRAWL_EXTENSION_IDS: v({ group: "bridge", schema: list(), description: "Allowed browser extension ids (comma-separated). Empty allows any extension origin." }),
  HYPERCRAWL_BRIDGE_ALLOW_NO_ORIGIN: v({ group: "bridge", schema: flag(false), default: "0", description: "Accept bridge clients without an Origin header (CLI tools)." }),

  // ---- egress
  HYPERCRAWL_ALLOW_PRIVATE_NETWORK: v({ group: "egress", schema: flag(false), default: "0", description: "Allow fetches to private, loopback and link-local addresses. Local development only." }),
  HYPERCRAWL_EGRESS_GUARD: v({ group: "egress", schema: oneOf(["cdp", "route"], "cdp"), default: "cdp", description: "Browser egress guard mechanism. cdp: Chrome-native CDP Fetch interception; every request and redirect hop is checked before Chrome sends it from its own network stack (browser-wide for browsers we launch, per page for an attached browser). route: the Playwright route / Puppeteer request-interception fallback. Targets without CDP always use route." }),
  HYPERCRAWL_EGRESS_NAVIGATION_FETCH: v({ group: "egress", schema: flag(true), default: "1", description: "Route fallback only (HYPERCRAWL_EGRESS_GUARD=route, or no CDP): walk Playwright navigation redirect chains from Node so every hop is checked before it is sent. Set 0 to let Chrome send navigations itself (keeps Chrome's TLS fingerprint; later hops are only caught after they are sent). Ignored by the default cdp guard, which never fetches from Node." }),

  // ---- platforms
  HYPERCRAWL_LINKEDIN_ACT: v({ group: "platforms", schema: flag(false), default: "0", description: "Owner decision: allow LinkedIn action scripts (hypercrawl_act action=script) on live LinkedIn hosts. Off by default; LinkedIn profile sessions stay read-only either way." }),
  HYPERCRAWL_SCRIPT_DAILY_CAP: v({ group: "platforms", schema: int(20, 0), default: "20", description: "Irreversible actions (posts, replies, comments, form sends) one tenant may run per action script in any rolling 24 hours via hypercrawl_act action=script. 0 = no cap." }),
  HYPERCRAWL_SCRIPT_MIN_GAP_S: v({ group: "platforms", schema: int(60, 0), default: "60", description: "Minimum seconds between two irreversible actions of one tenant and action script (hypercrawl_act action=script). 0 = no gap." }),
  HYPERCRAWL_INSTAGRAM_ACTIONS: v({ group: "platforms", schema: flag(false), default: "0", description: "Allow Instagram write actions." }),
  HYPERCRAWL_INSTAGRAM_DAILY_CEILING: v({ group: "platforms", schema: int(1000, 0), default: "1000", description: "Daily backstop on Instagram actions per account." }),
  HYPERCRAWL_ACCOUNT_LEASE_TTL_MS: v({ group: "platforms", schema: int(120000, 5000), default: "120000", description: "How long a worker holds a platform account before its lease expires unless renewed by heartbeat (a crashed holder's account is reclaimed after this)." }),
  HYPERCRAWL_ACCOUNT_COOLDOWN_BASE_MS: v({ group: "platforms", schema: int(900000, 1000), default: "900000", description: "Cooldown after an account's first detected block or challenge; doubles per consecutive block." }),
  HYPERCRAWL_ACCOUNT_COOLDOWN_MAX_MS: v({ group: "platforms", schema: int(86400000, 1000), default: "86400000", description: "Cap on the exponential post-block account cooldown." }),
  HYPERCRAWL_ACCOUNT_HOURLY_BUDGET: v({ group: "platforms", schema: int(60, 0), default: "60", description: "Leases (uses) per platform account per hour. 0 = unlimited." }),
  HYPERCRAWL_ACCOUNT_DAILY_BUDGET: v({ group: "platforms", schema: int(500, 0), default: "500", description: "Leases (uses) per platform account per UTC day. 0 = unlimited. Instagram uses HYPERCRAWL_INSTAGRAM_DAILY_CEILING instead." }),
  HYPERCRAWL_INSTAGRAM_ORG_IDS: v({ group: "platforms", schema: list(), description: "Organizations allowed to use Instagram (comma-separated). Unset allows all." }),
  HYPERCRAWL_LUMA_COOKIE_HEADER: v({ group: "platforms", schema: str(), secret: true, description: "Cookie header for Luma requests." }),

  // ---- collector
  HYPERCRAWL_COLLECTOR_URL: v({ group: "collector", schema: url(HTTP), description: "Remote collector endpoint." }),
  HYPERCRAWL_COLLECTOR_TOKEN: v({ group: "collector", schema: str(), secret: true, description: "Bearer token for the remote collector." }),
  HYPERCRAWL_COLLECTOR_TENANT: v({ group: "collector", schema: str(), description: "Tenant (owner) id at the remote collector." }),
  HYPERCRAWL_COLLECTOR_CONFIG: v({ group: "collector", schema: str(), default: "~/.config/hypercrawl/collector.json", description: "Collector plugin config file." }),

  // ---- cloud
  HYPERCRAWL_GCP_PROJECT: v({ group: "cloud", schema: str(), description: "GCP project for Firebase ID-token verification and Secret Manager session pushes." }),
  SOURCE_SESSION_ENC_KEY: v({ group: "cloud", schema: str(), secret: true, description: "scripts/merge-cloudrun-into-vm.ts only: session key of the source (Cloud Run) database." }),
  TARGET_SESSION_ENC_KEY: v({ group: "cloud", schema: str(), secret: true, description: "scripts/merge-cloudrun-into-vm.ts only: session key of the target (VM) database." }),
  MERGE_ROLE: v({ group: "cloud", schema: str(), description: "scripts/merge-cloudrun-into-vm.ts only: database role the merge runs as." }),

  // ---- deploy (read by shell scripts under deploy/)
  HYPERCRAWL_SEARXNG_PROXIES: v({ group: "deploy", schema: proxyList(), secret: true, description: "Outbound proxies for the SearXNG node (deploy/searxng/install.sh). Unset falls back to HYPERCRAWL_PROXIES, then HYPERCRAWL_RESIDENTIAL_PROXY." }),
  HYPERCRAWL_NODE: v({ group: "deploy", schema: absPath(), description: "Node binary used by the packaged collector plugin launcher." }),

  // ---- bench
  HYPERCRAWL_E2E_CODEX: v({ group: "bench", schema: flag(false), default: "0", description: "Opt in to the live Codex e2e checks (needs the native Hermes route configured)." }),
  BENCH_LIVE: v({ group: "bench", schema: flag(false), default: "0", description: "Include the live (network) bench suite." }),
  BENCH_PERF_ITERATIONS: v({ group: "bench", schema: int(30, 1), default: "30", description: "Iterations for the perf bench suite." }),
  BENCH_SCALE_SAMPLES: v({ group: "bench", schema: int(150, 1), default: "150", description: "Latency samples per measurement in the scale bench suite." }),
  BENCH_CORPUS_DIR: v({ group: "bench", schema: absPath(), description: "Directory holding the real-page corpus (manifest.json + raw/). Default bench/corpus." }),
  BENCH_CAPTURE_PROXY: v({ group: "bench", schema: url(HTTP), secret: true, description: "Outbound HTTP(S) proxy for a second-vantage corpus capture (bench:capture --vantage <name>). Never used for the primary capture." }),
  BENCH_SECOND_LABELS: v({ group: "bench", schema: absPath(), description: "Second labeller's label file for inter-labeller agreement (Cohen's kappa). Default <corpus>/labels-second.json." }),
} satisfies Record<string, EnvVarSpec>;

export type EnvVarName = keyof typeof ENV_VARS;

/** Variables whose name carries a suffix (one per site, provider, ...). */
export interface EnvPatternSpec {
  prefix: string;
  placeholder: string;
  group: ConfigGroup;
  schema: z.ZodType;
  description: string;
  secret?: boolean;
  example?: string;
}

export const ENV_PATTERNS: readonly EnvPatternSpec[] = [
  {
    prefix: "HYPERCRAWL_NATIVE_PROXY_",
    placeholder: "<HOST>",
    group: "proxy",
    schema: url(PROXY),
    secret: true,
    example: "HYPERCRAWL_NATIVE_PROXY_X_COM",
    description: "Per-site native capture exit; HOST is the hostname upper-cased with non-alphanumerics as `_` (x.com -> X_COM).",
  },
];

/** Typed values produced by {@link loadEnvConfig}. */
export type EnvConfig = { -readonly [K in EnvVarName]: z.output<(typeof ENV_VARS)[K]["schema"]> };

export interface ConfigIssue {
  name: string;
  /** `error`: value rejected (default used). `warning`: accepted but deprecated or suspicious. */
  level: "error" | "warning";
  message: string;
}

export interface LoadedEnvConfig {
  values: EnvConfig;
  /** Per-site / per-provider values from {@link ENV_PATTERNS}, keyed by full name. */
  dynamic: Record<string, string>;
  issues: ConfigIssue[];
  ok: boolean;
}

/** Variables no longer read at all; setting one is flagged so it can be renamed. */
export const REMOVED_ENV_VARS: Record<string, string> = {
  GHOST_DATA_DIR: "HYPERCRAWL_DATA_DIR",
  GHOST_WS_PORT: "HYPERCRAWL_WS_PORT",
  GHOST_WS_HOST: "HYPERCRAWL_WS_HOST",
  GHOST_COOKIE_SYNC_TTL: "HYPERCRAWL_COOKIE_SYNC_TTL",
  GHOST_LOG_LEVEL: "HYPERCRAWL_LOG_LEVEL",
  GHOST_CACHE_TTL_MS: "HYPERCRAWL_CACHE_TTL_MS",
  GHOST_CACHE_MAX_ENTRIES: "HYPERCRAWL_CACHE_MAX_ENTRIES",
  GHOST_MAX_CONTEXTS: "HYPERCRAWL_MAX_SESSIONS",
};

function rawValue(env: Env, name: string, spec: EnvVarSpec): string | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "" && !spec.emptyIsValue) return undefined;
  return trimmed;
}

function describeIssue(err: z.ZodError): string {
  return err.issues.map((i) => i.message).join("; ");
}

/**
 * Parse `env` against the schema. Never throws: a rejected value is reported in
 * `issues` and replaced by its default, so one typo cannot hide the others.
 * Issue messages never contain values.
 */
export function loadEnvConfig(env: Env = process.env): LoadedEnvConfig {
  const values: Record<string, unknown> = {};
  const issues: ConfigIssue[] = [];
  for (const [name, spec] of Object.entries(ENV_VARS) as [string, EnvVarSpec][]) {
    let raw = rawValue(env, name, spec);
    let source = name;
    if (raw === undefined) {
      for (const alias of spec.aliases ?? []) {
        const aliased = rawValue(env, alias, spec);
        if (aliased !== undefined) {
          raw = aliased;
          source = alias;
          issues.push({ name: alias, level: "warning", message: `deprecated; rename to ${name}` });
          break;
        }
      }
    }
    const parsed = spec.schema.safeParse(raw);
    if (parsed.success) {
      values[name] = parsed.data;
    } else {
      issues.push({ name: source, level: "error", message: `invalid value (${describeIssue(parsed.error)}); using the default` });
      values[name] = spec.schema.parse(undefined);
    }
  }
  const dynamic: Record<string, string> = {};
  for (const key of Object.keys(env)) {
    const pattern = ENV_PATTERNS.find((p) => key.startsWith(p.prefix) && key.length > p.prefix.length);
    if (!pattern) continue;
    const raw = env[key]?.trim();
    if (!raw) continue;
    const parsed = pattern.schema.safeParse(raw);
    if (parsed.success) dynamic[key] = raw;
    else issues.push({ name: key, level: "error", message: `invalid value (${describeIssue(parsed.error)}); ignored` });
  }
  for (const [old, replacement] of Object.entries(REMOVED_ENV_VARS)) {
    if (env[old]?.trim()) issues.push({ name: old, level: "warning", message: `no longer read; rename to ${replacement}` });
  }
  return { values: values as EnvConfig, dynamic, issues, ok: !issues.some((i) => i.level === "error") };
}

/** Is `name` declared (directly, as an alias, or by a pattern)? */
export function isDeclaredEnvVar(name: string): boolean {
  if (name in ENV_VARS) return true;
  if ((Object.values(ENV_VARS) as EnvVarSpec[]).some((s) => s.aliases?.includes(name))) return true;
  return ENV_PATTERNS.some((p) => name.startsWith(p.prefix));
}

export interface ConfigDescription {
  name: string;
  group: ConfigGroup;
  groupTitle: string;
  description: string;
  default?: string;
  example?: string;
  secret: boolean;
  aliases: readonly string[];
  pattern: boolean;
}

/** Flat, ordered description of every variable, for docs and `.env.example`. */
export function describeConfig(): ConfigDescription[] {
  const out: ConfigDescription[] = [];
  const order = Object.keys(CONFIG_GROUPS) as ConfigGroup[];
  for (const group of order) {
    for (const [name, spec] of Object.entries(ENV_VARS) as [string, EnvVarSpec][]) {
      if (spec.group !== group) continue;
      out.push({
        name,
        group,
        groupTitle: CONFIG_GROUPS[group],
        description: spec.description,
        ...(spec.default !== undefined ? { default: spec.default } : {}),
        ...(spec.example !== undefined ? { example: spec.example } : {}),
        secret: Boolean(spec.secret),
        aliases: spec.aliases ?? [],
        pattern: false,
      });
    }
    for (const p of ENV_PATTERNS) {
      if (p.group !== group) continue;
      out.push({
        name: `${p.prefix}${p.placeholder}`,
        group,
        groupTitle: CONFIG_GROUPS[group],
        description: p.description,
        ...(p.example !== undefined ? { example: p.example } : {}),
        secret: Boolean(p.secret),
        aliases: [],
        pattern: true,
      });
    }
  }
  return out;
}

/** Safe rendering of a value for diagnostics: secrets show only set/unset and length. */
export function redactEnvValue(name: string, raw: string | undefined): string {
  if (raw === undefined || raw.trim() === "") return "unset";
  const spec = (ENV_VARS as Record<string, EnvVarSpec>)[name];
  const pattern = ENV_PATTERNS.find((p) => name.startsWith(p.prefix));
  const secret = spec ? spec.secret : pattern ? pattern.secret : true;
  if (secret) return `set (${raw.trim().length} chars)`;
  return raw.trim();
}

// ---------------------------------------------------------------------------
// Legacy summary used by the CLI (bridge port, data dir, provider).
// ---------------------------------------------------------------------------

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
  /** Validation problems found while loading (no values included). */
  issues: ConfigIssue[];
}

/**
 * The CLI's summary view of the environment, derived from {@link loadEnvConfig}.
 * An invalid value falls back to its default (a bad port must never bind a random
 * one, a bad provider must never disable both backends) and is listed in `issues`.
 */
export function loadConfig(env: Env = process.env): HyperCrawlConfig {
  const { values, issues } = loadEnvConfig(env);
  const dataDir = values.HYPERCRAWL_DATA_DIR ?? join(homedir(), ".hypercrawl");
  return {
    dataDir,
    dbPath: join(dataDir, "registry.db"),
    wsPort: values.HYPERCRAWL_WS_PORT,
    wsHost: values.HYPERCRAWL_WS_HOST,
    cookieSyncTtlMs: values.HYPERCRAWL_COOKIE_SYNC_TTL,
    hasAnthropicKey: Boolean(values.ANTHROPIC_API_KEY),
    logLevel: values.HYPERCRAWL_LOG_LEVEL,
    llmProvider: values.HYPERCRAWL_LLM_PROVIDER,
    hermesLlmUrl: env.HERMES_LLM_URL?.trim() || undefined,
    hermesLlmToken: values.HERMES_LLM_TOKEN,
    hermesLlmModel: values.HERMES_LLM_MODEL,
    issues,
  };
}

/**
 * Are the LLM rungs (DOM agent, SoM, vision, tool generation) switched on?
 * Only HYPERCRAWL_LLM=1 turns them on; a credential alone does not.
 */
export function llmEnabled(env: Env = process.env): boolean {
  const raw = env.HYPERCRAWL_LLM?.trim().toLowerCase();
  return raw !== undefined && TRUE_WORDS.has(raw);
}

/** HYPERCRAWL_SNAPSHOT=1: the experimental snapshot read and ref steps are on. */
export function snapshotFeatureEnabled(env: Env = process.env): boolean {
  return loadEnvConfig(env).values.HYPERCRAWL_SNAPSHOT === true;
}

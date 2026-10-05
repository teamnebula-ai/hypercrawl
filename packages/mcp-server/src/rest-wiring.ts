/**
 * rest-wiring — build the REST façade's operations from the server deps, and the
 * OpenAPI document it serves. Keeps createRestFacade decoupled from the engine:
 * crawl/acquire/search here are thin adapters over deps.fetchHtml, the acquire
 * runner, and a SERP provider, each of which resolves the request tenant through
 * deps.tenantId's getter when run inside the façade's tenant context.
 */

import {
  htmlToMarkdown,
  getSerpProvider,
  serpLooksBlocked,
  serpResultsOffTopic,
  enforceSiteOperator,
  siteOperatorHost,
  serpOptsFromEnv,
  searchBudgetFromEnv,
  envProxyPoolUrls,
  unresponsiveEngines,
  SERP_PROVIDERS,
  dataPathHealth,
  createSerpRelevanceJudgeFromEnv,
  shouldRetryForJev,
  type SerpRelevanceJudge,
  probeProxyEgress,
  recordDataPathResult,
  runHealthChecks,
  summarizeHealth,
  type HealthReport,
  type SubsystemHealth,
} from "@hypercrawl/core";
import { selectAccount, type PoolAccount } from "@hypercrawl/platforms";
import { AccountStore } from "@hypercrawl/registry";
import { platformFetch } from "@hypercrawl/platforms";
import { buildAcquireRunner, type ServerDeps } from "./index.js";
import type { RestFacadeDeps } from "./rest-facade.js";
import { classifyCrawlError, classifyCrawlBody } from "./site-tools.js";

export interface BuildRestFacadeOptions {
  /** Resolve a raw API key to its tenant, or null. Omit only when authDisabled. */
  resolveTenant?: (apiKey: string) => Promise<{ tenantId: string; permissions?: string[] } | null>;
  authDisabled?: boolean;
  /** Override the readiness reporter (tests, or a deployment with extra probes). */
  health?: () => Promise<HealthReport>;
  /** Optional advisory JEV judge for ambiguous SERP result sets. */
  serpRelevanceJudge?: SerpRelevanceJudge;
}

/** The static OpenAPI 3.1 document for the /v1 surface. */
export const REST_OPENAPI_SPEC = {
  openapi: "3.1.0",
  info: {
    title: "HyperCrawl REST",
    version: "1.0.0",
    description:
      "Tenant-scoped HTTP surface for non-MCP callers. Authenticate with an API key: " +
      "`Authorization: Bearer hc_...`.",
  },
  servers: [{ url: "/" }],
  components: {
    securitySchemes: { apiKey: { type: "http", scheme: "bearer" } },
  },
  security: [{ apiKey: [] }],
  paths: {
    "/v1/health": {
      get: {
        summary: "Readiness probe — per-subsystem status",
        description:
          "Reports whether HyperCrawl can actually serve requests, not merely whether the " +
          "process is up. `checks` carries one entry per subsystem: `egress` (a CONNECT " +
          "through the configured proxy pool), `searxng` (the configured metasearch node), " +
          "and `search`/`crawl`/`acquire` (the outcome of recent REAL traffic on each data " +
          "path). Answers 503 when a critical subsystem is down. Use /v1/healthz for a " +
          "plain liveness check.",
        security: [],
        responses: {
          "200": { description: "ready (status ok, degraded, or unknown)" },
          "503": { description: "a critical subsystem is down; `checks` says which" },
        },
      },
    },
    "/v1/healthz": {
      get: {
        summary: "Liveness probe — is the process up",
        description: "A constant. It cannot fail while the server can answer, which is the point.",
        security: [],
        responses: { "200": { description: "alive" } },
      },
    },
    "/v1/accounts": {
      post: {
        summary: "Enroll an account from a caller-supplied session",
        description:
          "Add an authenticated account to the pool from a Playwright-shape storageState " +
          "the caller already holds -- no Chrome Collector required. The session is " +
          "encrypted at rest and is never returned. Pin it to a sticky residential exit " +
          "with `proxy`.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["platform", "label", "storageState"],
                properties: {
                  platform: { type: "string", description: "instagram | x | facebook | tiktok | linkedin" },
                  label: { type: "string", description: "distinguishes accounts of one platform" },
                  storageState: {
                    type: "object",
                    required: ["cookies", "origins"],
                    properties: { cookies: { type: "array" }, origins: { type: "array" } },
                  },
                  proxy: { type: "string", description: "sticky residential exit to pin this account to" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "enrolled (platform + label only; never the session)" },
          "400": { description: "malformed body" },
          "401": { description: "bad API key" },
          "403": { description: "key lacks the accounts scope" },
          "503": { description: "no account registry is configured" },
        },
      },
      delete: {
        summary: "Remove an account from the pool",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["platform", "label"],
                properties: { platform: { type: "string" }, label: { type: "string" } },
              },
            },
          },
        },
        responses: {
          "200": { description: "deleted" },
          "404": { description: "no such account" },
          "401": { description: "bad API key" },
          "403": { description: "key lacks the accounts scope" },
        },
      },
      get: {
        summary: "Per-platform authenticated-account pool state",
        description:
          "Which platforms this tenant can act as an authenticated account for, and how " +
          "healthy the pool is. `authenticatedCaptureAvailable` is false when no usable " +
          "account exists, in which case social captures fall back to anonymous browsing " +
          "and anything behind a login wall will fail. Credentials are never returned: " +
          "proxies are reported by host only, and session state is not exposed.",
        responses: {
          "200": { description: "the pool state" },
          "401": { description: "bad API key" },
          "403": { description: "key lacks the accounts scope" },
          "503": { description: "no account registry is configured" },
        },
      },
    },
    "/v1/sessions": {
      post: {
        summary: "Store a signed-in browser's cookies for a domain",
        description:
          "What the Collector extension's \"Send this site's login\" button calls. Later crawls " +
          "of the domain and its subdomains load these cookies. Every cookie must belong to " +
          "the domain; an empty list is refused. Encrypted at rest and never returned.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["domain", "cookies"],
                properties: {
                  domain: { type: "string", description: "bare host, e.g. linkedin.com" },
                  cookies: { type: "array", description: "chrome.cookies shape: name, value, domain, path, ..." },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "saved (domain and counts only)" },
          "400": { description: "empty, malformed, or foreign cookies" },
          "401": { description: "bad API key" },
          "403": { description: "key lacks the sessions scope" },
          "503": { description: "no session store is configured" },
        },
      },
      get: {
        summary: "List stored sessions (domain, cookie count, saved time; never the cookies)",
        responses: { "200": { description: "the sessions" }, "401": { description: "bad API key" } },
      },
      delete: {
        summary: "Delete the stored session for one domain",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object", required: ["domain"], properties: { domain: { type: "string" } } },
            },
          },
        },
        responses: { "200": { description: "deleted" }, "404": { description: "no session for that domain" } },
      },
    },
    "/v1/crawl": {
      post: {
        summary: "Fetch one URL as markdown (or html)",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["url"],
                properties: {
                  url: { type: "string", format: "uri" },
                  format: { type: "string", enum: ["markdown", "html"] },
                },
              },
            },
          },
        },
        responses: { "200": { description: "the page content" }, "401": { description: "bad API key" } },
      },
    },
    "/v1/acquire": {
      post: {
        summary: "Run the acquire() ladder on one URL (structured data)",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["url"],
                properties: {
                  url: { type: "string", format: "uri" },
                  intent: { type: "string", enum: ["markdown", "data"] },
                },
              },
            },
          },
        },
        responses: { "200": { description: "the acquired payload" }, "401": { description: "bad API key" } },
      },
    },
    "/v1/instagram/discover": {
      post: {
        summary: "Instagram profile (and audience candidates) for one reference account",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["referenceUrl"],
                properties: {
                  referenceUrl: { type: "string", format: "uri" },
                  searchTerms: { type: "array", items: { type: "string" } },
                  limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "{ profile, candidates }" },
          "401": { description: "bad API key" },
          "502": { description: "the profile could not be read" },
        },
      },
    },
    "/v1/search": {
      post: {
        summary: "Web search via a SERP provider",
        description:
          "Returns `{ query, provider, results }`. Omit `provider` to escalate across engines " +
          "(a configured SearXNG node first, then the public ones); PASS one to PIN that engine — " +
          "a pinned engine that cannot answer is reported blocked rather than silently answered " +
          "by another, so the `provider` echoed back always equals the one requested.\n\n" +
          "A failure is never an empty list. When no engine could answer — blocked by a " +
          "challenge, unreachable, unconfigured, or serving results with no lexical overlap with " +
          "the query (a shared exit answering someone else's search) — the response carries " +
          "`blocked: true` with `attempts` and a human-readable `error`, and `results` is `[]`. " +
          "An empty `results` WITHOUT `blocked` means the query genuinely had no hits.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["query"],
                properties: {
                  query: { type: "string" },
                  provider: {
                    type: "string",
                    enum: ["duckduckgo", "bing", "brave", "searxng"],
                    description: "Pin the engine. Omit to escalate across all of them.",
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "organic results, or a blocked/off-topic report",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["query", "provider", "results"],
                  properties: {
                    query: { type: "string" },
                    provider: { type: "string" },
                    results: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["url", "title"],
                        properties: {
                          url: { type: "string" },
                          title: { type: "string" },
                          snippet: { type: "string" },
                        },
                      },
                    },
                    blocked: { type: "boolean", description: "present and true only on failure" },
                    attempts: { type: "integer", description: "engine fetches made before giving up" },
                    error: { type: "string", description: "why no engine could answer" },
                  },
                },
              },
            },
          },
          "401": { description: "bad API key" },
        },
      },
    },
  },
} as const;


/**
 * Field names the consumer scores on.
 *
 * mapProfile emits followerCount/postCount (singular); EngageMate's scorer
 * reads followersCount/postsCount (plural) and falls back to followers/posts.
 * Passing the record through unmapped is not a type error and not a runtime
 * error — every account simply scores as having zero followers and zero posts,
 * so nothing qualifies and the reason given is "fewer_than_500_followers".
 * Emit both spellings so neither side has to be right.
 */
export function toDiscoveryProfile(
  fields: Record<string, unknown>,
  recordId?: unknown,
): Record<string, unknown> {
  const followers = fields.followerCount;
  const posts = fields.postCount;
  const { id: _fieldId, ...publicFields } = fields;
  return {
    ...publicFields,
    ...(typeof recordId === "string" && /^\d+$/.test(recordId) ? { id: recordId } : {}),
    ...(typeof followers === "number" ? { followersCount: followers, followers } : {}),
    ...(typeof posts === "number" ? { postsCount: posts, posts } : {}),
  };
}

/** Build the façade's operation deps from the server deps. */
/** Host of a proxy URL, or null. NEVER the whole URL: it carries credentials. */
function proxyHost(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}


/**
 * Which subsystems, being down, mean HyperCrawl cannot do its job.
 *
 * `egress` is here because every browser rung routes through the proxy pool: a
 * 407 there is not a degraded feature, it is the product. The data paths are
 * here because a run of real failures is the most direct statement possible that
 * the thing does not work.
 */
const CRITICAL_SUBSYSTEMS = ["egress", "search", "crawl", "acquire"] as const;

/**
 * Stop waiting on `p` after `ms`, whatever `p` decides to keep doing.
 *
 * BOTH GUARDS ARE NEEDED, and the reason is not obvious from the call site.
 * `deps.fetchHtml` is not one page load: on the server path it is
 * `fetchWithEscalation`, which climbs direct -> captcha -> residential proxy ->
 * managed unblocker, each its own browser navigation. Passing `timeoutMs` bounds
 * a NAVIGATION, so a single engine could still spend four of them and blow the
 * per-engine cap several times over. This bounds the ENGINE. The navigation
 * timeout stays because it actually cancels the page; this only stops the search
 * ladder waiting on it.
 */
function withDeadline<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bell = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded its ${ms}ms slice`)), ms);
  });
  return Promise.race([p, bell]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

/**
 * Ask a configured SearXNG node whether it can still answer.
 *
 * Free (it is our own loopback node) and fast, so it can run on every readiness
 * poll. Reports `degraded` rather than `down` when the node answers but its
 * upstream engines are all blocked: HyperCrawl can still fall back to the public
 * engines, but somebody should know the metasearch tier has stopped earning its
 * place at the front of the ladder.
 */
export async function probeSearxng(
  baseUrl: string | undefined,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<SubsystemHealth> {
  const now = opts.now ?? Date.now;
  if (!baseUrl) return { status: "unconfigured", detail: "no HYPERCRAWL_SEARXNG_URL configured" };
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const started = now();
  const url = `${baseUrl.replace(/\/$/, "")}/search?q=hypercrawl+health&format=json`;
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.text();
    const latencyMs = now() - started;
    if (!res.ok) {
      return { status: "down", detail: `searxng answered HTTP ${res.status}`, latencyMs, checkedAt: now() };
    }
    const unresponsive = unresponsiveEngines(body);
    if (unresponsive.length > 0) {
      return {
        status: "degraded",
        detail: `searxng upstream engines unresponsive: ${unresponsive.join(", ")}`,
        latencyMs,
        checkedAt: now(),
      };
    }
    return { status: "ok", latencyMs, checkedAt: now() };
  } catch (err) {
    return {
      status: "down",
      detail: `searxng unreachable: ${err instanceof Error ? err.message : String(err)}`,
      latencyMs: now() - started,
      checkedAt: now(),
    };
  }
}

/**
 * Build the readiness report served at `/v1/health`.
 *
 * Bounded on purpose. A probe that can hang is the bug it exists to catch, so
 * every active check races a shared budget, and the whole report is cached for a
 * few seconds — a monitor polling once a second must not turn into a CONNECT
 * storm against a metered proxy.
 */
export function buildHealthReporter(
  opts: {
    version?: string;
    env?: NodeJS.ProcessEnv;
    ttlMs?: number;
    budgetMs?: number;
    now?: () => number;
    probes?: Record<string, () => Promise<SubsystemHealth>>;
  } = {},
): () => Promise<HealthReport> {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? 10_000;
  let cached: { at: number; report: HealthReport } | undefined;
  let inFlight: Promise<HealthReport> | undefined;

  const build = async (): Promise<HealthReport> => {
    const env = opts.env ?? process.env;
    const active = opts.probes ?? {
      egress: () => probeProxyEgress(undefined, { env }),
      searxng: () => probeSearxng(serpOptsFromEnv(env).searxngBaseUrl),
    };
    const checks: Record<string, SubsystemHealth> = {
      ...(await runHealthChecks(active, { budgetMs: opts.budgetMs ?? 6_000 })),
      // Passive: what the real traffic did. See health.ts for why these are not
      // synthesized.
      search: dataPathHealth("search"),
      crawl: dataPathHealth("crawl"),
      acquire: dataPathHealth("acquire"),
    };
    return {
      ...summarizeHealth(checks, CRITICAL_SUBSYSTEMS),
      checks,
      ...(opts.version ? { version: opts.version } : {}),
    };
  };

  return async () => {
    if (cached && now() - cached.at < ttlMs) return cached.report;
    // Collapse concurrent polls onto one pass rather than probing per caller.
    inFlight ??= build().finally(() => {
      inFlight = undefined;
    });
    const report = await inFlight;
    cached = { at: now(), report };
    return report;
  };
}

export function buildRestFacadeDeps(
  deps: ServerDeps,
  opts: BuildRestFacadeOptions
): RestFacadeDeps {
  const acquireRunner = buildAcquireRunner(deps);
  const serpRelevanceJudge = opts.serpRelevanceJudge ?? createSerpRelevanceJudgeFromEnv(process.env);
  // Lazy: constructing it reaches for DATABASE_URL, and a deployment without a
  // registry should still serve crawl/acquire/search rather than fail at wiring.
  let store: AccountStore | undefined;
  const accountStore = {
    listAllMeta: (tenantId: string) => (store ??= new AccountStore()).listAllMeta(tenantId),
    put: (input: Parameters<AccountStore["put"]>[0]) => (store ??= new AccountStore()).put(input),
    deleteAccount: (tenantId: string, platform: string, label: string) =>
      (store ??= new AccountStore()).deleteAccount(tenantId, platform, label),
  };
  return {
    // Only wired when the caller supplies it (a DB is configured). Absent -> the
    // façade returns an explicit 503 on authed routes ("auth unavailable"),
    // rather than a misleading 401 or an omitted-resolver 500.
    ...(opts.resolveTenant ? { resolveTenant: opts.resolveTenant } : {}),
    ...(opts.authDisabled ? { authDisabled: true } : {}),
    health: opts.health ?? buildHealthReporter({ ...(deps.version ? { version: deps.version } : {}) }),
    openApiSpec: REST_OPENAPI_SPEC,
    // The Collector extension's push target. All three or none: a store that
    // can write but not list or delete would leave a login nobody can revoke.
    ...(deps.authImport && deps.authList && deps.authDelete
      ? { sessions: { save: deps.authImport, list: deps.authList, remove: deps.authDelete } }
      : {}),
    // crawl and acquire report their real outcomes to the health surface. They
    // are far too expensive to synthesize on a probe -- one acquire of
    // example.com took 383s on hypercrawl-vm with the egress proxy 407ing -- so
    // the traffic the server already serves IS the check. Without this, a
    // browser path that fails on every request still reads as healthy.
    crawl: async (url, { format }) => {
      // TMN-1813: distinguishable failure modes. A raw throw here used to give
      // the caller a 500 with a stringy body, so a challenge page and a DNS
      // failure looked the same downstream and the audit could not tell them
      // apart. Now the handler classifies the failure into one of the codes in
      // docs/error-codes.md and returns a structured envelope alongside the
      // usual 200. The success shape ({url, markdown} / {url, html}) is
      // unchanged. Also runs classifyCrawlBody on a successful fetch so an
      // interstitial served with 200 is not returned as if it were content.
      let html: string;
      try {
        html = await deps.fetchHtml(url);
      } catch (err) {
        const envelope = classifyCrawlError(err);
        recordDataPathResult("crawl", false, envelope.error);
        return { url, blocked: true, ...envelope };
      }
      const bodyProblem = classifyCrawlBody(html);
      if (bodyProblem) {
        recordDataPathResult("crawl", false, bodyProblem.error);
        return { url, blocked: true, ...bodyProblem };
      }
      recordDataPathResult("crawl", true);
      await deps.registry.recordRequest(deps.tenantId, new URL(url).hostname, "ok").catch(() => {});
      return format === "html" ? { url, html } : { url, markdown: htmlToMarkdown(html) };
    },
    acquire: async (url, { intent }) => {
      const o = await acquireRunner(url, intent === "data" ? { needle: undefined } : {});
      // `blocked` is acquire's own verdict that no rung satisfied the intent, so
      // it is the honest success/failure signal -- not whether the call threw.
      recordDataPathResult("acquire", !o.blocked, o.reason);
      // TMN-1813 AC 4: add a machine-readable code alongside the existing
      // string `reason`. `reason` stays for backward compat; code lets a caller
      // filter without regexing a human message. When acquire has no better
      // signal (its rungs each fail their own way), map the reason string
      // through classifyCrawlError to reuse the shared table.
      const envelope = o.blocked ? classifyCrawlError(o.reason ?? "blocked") : undefined;
      return {
        url,
        ...(o.data !== undefined ? { data: o.data } : {}),
        ...(o.markdown !== undefined ? { markdown: o.markdown } : {}),
        via: o.via,
        costUsd: o.costUsd,
        blocked: o.blocked,
        ...(o.reason ? { reason: o.reason } : {}),
        ...(envelope ? { code: envelope.code, retryable: envelope.retryable } : {}),
      };
    },
    instagramDiscover: async (referenceUrl, { searchTerms: _searchTerms, limit: _limit }) => {
      // The provider short-circuits to its own browser + residential proxy on
      // purpose: Instagram authwalls the cheap fetch tiers. deps carries the
      // capture seams already wired for the MCP surface, so the façade reuses
      // them rather than standing up a second browser stack.
      const result = await platformFetch(
        { url: referenceUrl, capability: "profile" },
        {
          ...(deps.browserCapture ? { browserCapture: deps.browserCapture } : {}),
          ...(deps.browserCaptureAll ? { browserCaptureAll: deps.browserCaptureAll } : {}),
          ...(deps.browserRenderHtml ? { browserRenderHtml: deps.browserRenderHtml } : {}),
        },
      );
      const record = result?.records?.[0];
      if (!record) {
        // Distinguish "we could not read it" from "it is empty". The caller
        // treats a non-200 as a discovery failure and says so, rather than
        // analysing a blank profile and producing a confident wrong answer.
        throw new Error(`instagram profile unavailable for ${referenceUrl}`);
      }
      // Candidates need a full scored profile each (followers, posts,
      // biography, recent engagement), which means one browser page load per
      // candidate through a paid proxy. The provider also exposes no Instagram
      // SEARCH capability, only profile and posts. Returning [] is honest and
      // lets the caller proceed: an empty candidate list is handled, a wrong
      // one is not.
      return {
        profile: toDiscoveryProfile((record.fields ?? {}) as Record<string, unknown>, record.id),
        candidates: [],
      };
    },
    // Pool state, so a caller can tell an AUTHENTICATED capture from an
    // anonymous one that happens to have worked.
    //
    // This matters because the fallback is silent by construction: when no
    // healthy account exists, buildAccountCaptures hands back the anonymous
    // capture and every route keeps answering 200. Public profile data still
    // comes back, so it looks fine -- right up to the point something needs a
    // login, which then fails for a reason the caller cannot see from here.
    // The live pool on hypercrawl-vm holds ZERO accounts today.
    //
    // `available` is computed by asking selectAccount, NOT by re-deriving
    // eligibility: cooldowns and ban counts are its rules, and a second copy
    // here would drift and start reporting a capability that does not exist.
    //
    // NOTHING SECRET IS RETURNED. proxyUrl carries credentials
    // (http://user:pass@host), so only its host is reported, and storageState
    // is never read.
    accounts: async () => {
      const metas = await accountStore.listAllMeta(deps.tenantId);
      const now = Date.now();
      const platforms = [...new Set(metas.map((m) => m.platform))].sort();
      return {
        platforms: platforms.map((platform) => {
          const forPlatform = metas.filter((m) => m.platform === platform);
          const counts: Record<string, number> = {};
          for (const m of forPlatform) counts[m.health] = (counts[m.health] ?? 0) + 1;
          return {
            platform,
            total: forPlatform.length,
            health: counts,
            available: selectAccount(forPlatform as readonly PoolAccount[], platform, now) !== null,
            accounts: forPlatform.map((m) => ({
              label: m.label,
              health: m.health,
              banCount: m.banCount,
              lastOkAt: m.lastOkAt ?? null,
              cooldownUntil: m.cooldownUntil ?? null,
              proxyHost: proxyHost(m.proxyUrl),
            })),
          };
        }),
        // Stated plainly so an empty pool reads as a cause, not an absence.
        authenticatedCaptureAvailable: platforms.some(
          (p) =>
            selectAccount(
              metas.filter((m) => m.platform === p) as readonly PoolAccount[],
              p,
              now,
            ) !== null,
        ),
      };
    },

    enrollAccount: async (input) => {
      // storageState is encrypted at rest inside put() (SESSION_ENC_KEY, AES),
      // so it never reaches the database in the clear and is never logged here.
      //
      // health: "healthy", EXPLICITLY. put() defaults a new row to "unverified",
      // and isEligible() excludes everything that is not healthy or cooling, so
      // an unverified account is NEVER selected -- and the only thing that
      // promotes unverified -> healthy is markOk after a successful capture,
      // which never runs because the account was never selected. That is a
      // deadlock: enrolling would produce a permanently unusable account.
      //
      // The Collector flow avoids it with a separate verify step
      // (hypercrawl_account_verify) that probes the session and writes health
      // back. There is no REST verify route, so over REST the honest choice is
      // to trust the session the caller is asserting works and let the pool's
      // own ok/cooling/banned transitions demote it from the first real use if
      // that assertion is wrong. A bad session costs one failed capture, not a
      // dead pool entry.
      await accountStore.put({
        tenantId: deps.tenantId,
        platform: input.platform,
        label: input.label,
        storageState: input.storageState as { cookies: unknown[]; origins: unknown[] },
        health: "healthy",
        ...(input.proxyUrl ? { proxyUrl: input.proxyUrl } : {}),
      });
    },
    deleteAccount: (platform, label) =>
      accountStore.deleteAccount(deps.tenantId, platform, label),

    search: async (query, { provider }) => {
      // ESCALATE ACROSS ENGINES, and never report a block as an empty result.
      //
      // This used to call one provider and return `p.parse(...)` verbatim. When
      // DuckDuckGo rate-limits a datacenter IP it still answers 200 with an
      // interstitial, which parses to zero organic results -- so the route
      // returned `{ results: [] }` and a blocked engine was indistinguishable
      // from a query that genuinely matched nothing. Observed on hypercrawl-vm:
      // every query, including bare "coffee", came back empty in ~31s.
      //
      // The outcomes are distinct:
      //   results found, on topic        -> return them
      //   zero, engine NOT blocked       -> an honest zero; returned only once every engine agrees
      //   zero or off-topic, blocked     -> retry from another exit, then the next engine
      // and a search no engine could answer returns `blocked: true` with the diagnosis.
      //
      // Engine order. A `site:` query goes to Brave first, on evidence rather
      // than preference: measured on hypercrawl-vm 2026-08-27 for
      // "specialty coffee roaster site:instagram.com", DuckDuckGo returned an
      // honest zero (it indexes site: on instagram.com poorly) and Bing ignored
      // the operator outright, answering with ten off-host results. Brave
      // returned twenty profiles. A configured SearXNG instance is tried FIRST:
      // it is our own metasearch node, so it does not rate-limit a datacenter IP
      // the way DuckDuckGo, Bing and Brave do.
      //
      // A caller that NAMES a provider gets that provider and only that one. The
      // old `[provider, ...everyone else]` meant `provider: "duckduckgo"` could
      // come back as Brave's answer with no way to tell -- a request that is not
      // honoured is worse than one that fails, because the caller cannot see it.
      //
      // AND IT ANSWERS INSIDE A BUDGET. Escalation had no clock: four engines,
      // each a real browser navigation with its own 30s timeout, so a blocked
      // engine set cost ~90s and the caller's read timeout always fired first.
      // Every rung below is bounded, including each retry from a new exit, and
      // the ladder stops climbing when the budget is gone.
      const serpOpts = serpOptsFromEnv(process.env);
      const budget = searchBudgetFromEnv(process.env);
      const deadline = Date.now() + budget.totalMs;
      /** Time left for the next fetch: never more than one engine's cap. */
      const engineBudget = (): number => Math.min(budget.perEngineMs, deadline - Date.now());
      const searxngConfigured = Boolean(serpOpts.searxngBaseUrl);
      const all = Object.keys(SERP_PROVIDERS);
      const publicOrder = siteOperatorHost(query)
        ? ["brave", ...all.filter((id) => id !== "brave")]
        : all;
      const order = provider
        ? [provider]
        : searxngConfigured
          ? ["searxng", ...publicOrder.filter((id) => id !== "searxng")]
          : publicOrder.filter((id) => id !== "searxng");
      const blocked: string[] = [];
      const unavailable: string[] = [];
      const offTopic: string[] = [];
      const honestlyEmpty: string[] = [];
      const untried: string[] = [];
      let ranOutOfTime = false;
      let attempts = 0;
      for (const id of order) {
        const p = getSerpProvider(id);
        if (!p) continue;
        if (engineBudget() <= 0) {
          // Out of clock. Record what we never got to, so the error names the
          // difference between "we tried it and it failed" and "we never asked".
          ranOutOfTime = true;
          untried.push(id);
          continue;
        }
        let url: string;
        try {
          // searchUrl THROWS for a provider that needs configuration it does
          // not have (searxng wants a base URL). That is "not configured", not
          // "blocked": an unconfigured engine is an operator choice, a blocked
          // one is an engine refusing us.
          url = p.searchUrl(query, serpOpts);
        } catch {
          unavailable.push(id);
          continue;
        }
        // Engines rate-limit by exit IP, so a block is usually a property of the
        // exit, not the query. deps.fetchHtml draws the next rotation-pool member
        // on every call, so a retry leaves from a different IP. A JSON provider is
        // our own node reached directly, where another attempt changes nothing.
        const poolSize = envProxyPoolUrls(process.env).length;
        const maxAttempts = !p.json && poolSize > 1 ? Math.min(3, poolSize) : 1;
        let verdict: "blocked" | "empty" | "offTopic" = "blocked";
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          const ms = engineBudget();
          if (ms <= 0) break;
          attempts += 1;
          let body: string;
          try {
            // The signal is p.json, NOT the provider id. deps.fetchHtml is right
            // for public engines, and wrong for a private JSON node: the proxy
            // cannot route its loopback address, and a browser wraps the JSON in
            // <pre> so the parse fails. BOTH RUNGS ARE ON A CLOCK: a SearXNG node
            // that accepts the connection and then hangs must not hang the
            // request, and the browser gets the remaining budget as its
            // navigation timeout.
            body = p.json
              ? await fetch(url, { signal: AbortSignal.timeout(ms) }).then((r) => r.text())
              : await withDeadline(deps.fetchHtml(url, { timeoutMs: ms }), ms, id);
          } catch {
            // An engine that will not answer is as unusable as one that blocks.
            verdict = "blocked";
            continue;
          }
          const parsed = p.parse(body, url);
          // An engine that returned rows but honoured no `site:` in the query did
          // not answer it. Treat that like a block.
          const { results, ignored } = enforceSiteOperator(query, parsed);
          if (ignored) {
            verdict = "blocked";
            continue;
          }
          if (results.length > 0) {
            // Rows sharing NO vocabulary with the query are not an answer to it.
            // Observed on hypercrawl-vm 2026-09-14: shared residential exits
            // served results for other queries, well-formed and cleanly parsed.
            // It is a property of the exit, so retry from the next one.
            if (serpResultsOffTopic(query, results)) {
              verdict = "offTopic";
              continue;
            }
            if (serpRelevanceJudge) {
              const remaining = engineBudget();
              if (remaining > 100) {
                const relevance = await serpRelevanceJudge.assess(query, results, Math.min(3_000, remaining));
                if (shouldRetryForJev(relevance)) {
                  verdict = "offTopic";
                  continue;
                }
              }
            }
            recordDataPathResult("search", true);
            return { query, provider: p.id, results };
          }
          // So an honest zero escalates to the next ENGINE, and is only RETURNED
          // once every engine has agreed. It does NOT retry this engine from
          // another exit: the answer is the same from every IP.
          if (!serpLooksBlocked(body, parsed, { json: p.json })) {
            verdict = "empty";
            break;
          }
          verdict = "blocked";
        }
        if (verdict === "empty") {
          honestlyEmpty.push(id);
          continue;
        }
        if (verdict === "offTopic") offTopic.push(id);
        else blocked.push(id);
      }
      // The last engine can consume the remaining budget without another loop
      // iteration to notice it. Preserve that timeout diagnosis too.
      ranOutOfTime ||= Date.now() >= deadline;
      // Every engine that could answer said "nothing". That is a real empty
      // result -- but only when the ladder FINISHED. An empty answer produced by
      // running out of clock is an unfinished search, not agreement.
      if (honestlyEmpty.length > 0 && !ranOutOfTime) {
        recordDataPathResult("search", true);
        return { query, provider: honestlyEmpty[honestlyEmpty.length - 1]!, results: [] };
      }
      const detail = [
        blocked.length ? `blocked or unreachable: ${blocked.join(", ")}` : "",
        offTopic.length ? `answered off-topic (exit served results for another query): ${offTopic.join(", ")}` : "",
        honestlyEmpty.length ? `no hits: ${honestlyEmpty.join(", ")}` : "",
        unavailable.length ? `not configured: ${unavailable.join(", ")}` : "",
        untried.length ? `out of time before: ${untried.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("; ");
      // The health surface learns from real traffic, so a run of failures like
      // this shows up on /v1/health instead of only in the caller's timeout.
      recordDataPathResult("search", false, detail);
      // The documented failure shape, matching hypercrawl_search on the MCP side
      // so one contract describes both surfaces. This used to throw, which the
      // facade rendered as a 500 carrying a prose string. `results: []` is present
      // and empty so a consumer reading `.results` still works; `blocked: true`
      // is how it learns that empty means failure, not absence.
      return {
        query,
        provider: provider ?? blocked[blocked.length - 1] ?? offTopic[offTopic.length - 1] ?? order[0]!,
        results: [],
        blocked: true,
        attempts,
        error: ranOutOfTime
          ? `search exhausted its ${budget.totalMs}ms budget before the engines agreed (${detail})`
          : `no SERP provider could answer this query (${detail})`,
      };
    },
  };
}

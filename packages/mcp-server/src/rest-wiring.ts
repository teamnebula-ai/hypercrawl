/**
 * rest-wiring — build the REST façade's operations from the server deps, and the
 * OpenAPI document it serves. Keeps createRestFacade decoupled from the engine:
 * crawl/acquire/search here are thin adapters over deps.fetchHtml, the acquire
 * runner, and a SERP provider, each of which resolves the request tenant through
 * deps.tenantId's getter when run inside the façade's tenant context.
 */

import { htmlToMarkdown, getSerpProvider, serpLooksBlocked, serpResultsOffTopic, enforceSiteOperator, siteOperatorHost, serpOptsFromEnv, envProxyPoolUrls, SERP_PROVIDERS } from "@hypercrawl/core";
import { selectAccount, type PoolAccount } from "@hypercrawl/platforms";
import { AccountStore } from "@hypercrawl/registry";
import { platformFetch } from "@hypercrawl/platforms";
import { buildAcquireRunner, type ServerDeps } from "./index.js";
import type { RestFacadeDeps } from "./rest-facade.js";

export interface BuildRestFacadeOptions {
  /** Resolve a raw API key to its tenant, or null. Omit only when authDisabled. */
  resolveTenant?: (apiKey: string) => Promise<{ tenantId: string; permissions?: string[] } | null>;
  authDisabled?: boolean;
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
      get: { summary: "Liveness probe", security: [], responses: { "200": { description: "ok" } } },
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
export function toDiscoveryProfile(fields: Record<string, unknown>): Record<string, unknown> {
  const followers = fields.followerCount;
  const posts = fields.postCount;
  return {
    ...fields,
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


export function buildRestFacadeDeps(
  deps: ServerDeps,
  opts: BuildRestFacadeOptions
): RestFacadeDeps {
  const acquireRunner = buildAcquireRunner(deps);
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
    openApiSpec: REST_OPENAPI_SPEC,
    crawl: async (url, { format }) => {
      const html = await deps.fetchHtml(url);
      await deps.registry.recordRequest(deps.tenantId, new URL(url).hostname, "ok").catch(() => {});
      return format === "html" ? { url, html } : { url, markdown: htmlToMarkdown(html) };
    },
    acquire: async (url, { intent }) => {
      const o = await acquireRunner(url, intent === "data" ? { needle: undefined } : {});
      return {
        url,
        ...(o.data !== undefined ? { data: o.data } : {}),
        ...(o.markdown !== undefined ? { markdown: o.markdown } : {}),
        via: o.via,
        costUsd: o.costUsd,
        blocked: o.blocked,
        ...(o.reason ? { reason: o.reason } : {}),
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
        profile: toDiscoveryProfile((record.fields ?? {}) as Record<string, unknown>),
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
      // ESCALATE ACROSS ENGINES, and never report a failure as an empty result.
      //
      // This used to call one provider and return `p.parse(...)` verbatim. When
      // DuckDuckGo rate-limits a datacenter IP it still answers 200 with an
      // interstitial, which parses to zero organic results -- so the route
      // returned `{ results: [] }` and a blocked engine was indistinguishable
      // from a query that genuinely matched nothing. Observed on hypercrawl-vm:
      // every query, including bare "coffee", came back empty in ~31s.
      //
      // serp.ts exports serpLooksBlocked for exactly this and nothing was
      // calling it. The outcomes are now distinct:
      //   results found, on topic  -> return them
      //   results found, off topic -> junk; treat as blocked (see below)
      //   zero, engine NOT blocked -> genuinely empty, return [] honestly
      //   zero, engine blocked     -> retry from another exit, then next engine
      // and if nothing can answer we return the documented
      // { blocked, attempts, error } shape, because "" is a lie the caller
      // cannot detect and would cache as a real answer.
      //
      // Engine order. A `site:` query goes to Brave first, on evidence rather
      // than preference: measured on hypercrawl-vm 2026-08-27 for
      // "specialty coffee roaster site:instagram.com", DuckDuckGo returned an
      // honest zero (it indexes site: on instagram.com poorly) and Bing ignored
      // the operator outright, answering with ten off-host results. Brave
      // returned twenty profiles. Walking the default order therefore spent
      // ~35s on two engines that could not answer before reaching the one that
      // could, on a request a person is waiting for.
      //
      // A configured SearXNG instance is tried FIRST, ahead of every public
      // engine. It is our own metasearch node, so it does not rate-limit a
      // datacenter IP the way DuckDuckGo, Bing and Brave do -- which is the
      // whole failure this path keeps working around. When it is absent the
      // order is unchanged: brave-first for a site: query, default otherwise.
      const serpOpts = serpOptsFromEnv(process.env);
      const searxngConfigured = Boolean(serpOpts.searxngBaseUrl);
      const all = Object.keys(SERP_PROVIDERS);
      const publicOrder = siteOperatorHost(query)
        ? ["brave", ...all.filter((id) => id !== "brave")]
        : all;
      // An EXPLICIT provider PINS the engine; it does not merely head the
      // ladder. Reported 2026-09-14: requests naming duckduckgo and searxng both
      // answered `"provider":"bing"`, because the named engine was blocked and
      // the ladder walked on while the echo described whoever answered. A caller
      // comparing engines was silently measuring one engine, and a caller
      // pinning our own SearXNG node was silently back on a public one. Asking
      // for an engine and getting another is not an escalation, it is a wrong
      // answer -- so a pinned engine that cannot answer is reported as blocked.
      const order = provider
        ? [provider]
        : searxngConfigured
          ? ["searxng", ...publicOrder.filter((id) => id !== "searxng")]
          : publicOrder.filter((id) => id !== "searxng");
      const blocked: string[] = [];
      const unavailable: string[] = [];
      const offTopic: string[] = [];
      const honestlyEmpty: string[] = [];
      let attempts = 0;
      for (const id of order) {
        const p = getSerpProvider(id);
        if (!p) continue;
        let url: string;
        try {
          // searchUrl THROWS for a provider that needs configuration it does
          // not have (searxng wants a base URL). Skipping it is right, and it
          // must not be counted as "blocked" -- an unconfigured engine is an
          // operator choice, a blocked one is an engine refusing us, and
          // conflating them would send someone hunting the wrong problem.
          url = p.searchUrl(query, serpOpts);
        } catch {
          unavailable.push(id);
          continue;
        }
        // Engines rate-limit by EXIT IP, so a block is a property of the exit
        // rather than of the query, and the same query succeeds from a different
        // one. deps.fetchHtml draws the next member of the rotation pool on each
        // call, so attempt N+1 leaves from a different IP than attempt N. The
        // MCP search path has always done this; REST asked each engine exactly
        // once and moved on, which is why every public engine looked
        // simultaneously blocked from hypercrawl-vm. No pool -> retries would be
        // same-IP and futile, so cap at one. JSON providers are our own node on
        // loopback: not rate-limited, not proxied, nothing to rotate.
        const poolSize = envProxyPoolUrls(process.env).length;
        const maxAttempts = !p.json && poolSize > 1 ? Math.min(3, poolSize) : 1;
        let verdict: "blocked" | "empty" | "offTopic" = "blocked";
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          attempts += 1;
          let body: string;
          try {
            // A JSON provider (searxng) is fetched with a plain GET; an HTML
            // engine goes through deps.fetchHtml, a real browser on the
            // residential proxy.
            //
            // The signal is p.json, NOT the provider id. deps.fetchHtml is right
            // for public engines, which block datacenter IPs, and wrong for a
            // private JSON node two ways: the proxy cannot route its loopback
            // address, and a browser wraps the JSON in <pre> so the parse fails.
            // Keying on p.json rather than `id === "searxng"` means a second
            // JSON provider gets this right for free, and it matches how the MCP
            // search path (site-tools.ts) already decides.
            body = p.json
              ? await fetch(url).then((r) => r.text())
              : await deps.fetchHtml(url);
          } catch {
            // An engine that will not answer is as unusable as one that blocks.
            verdict = "blocked";
            continue;
          }
          const parsed = p.parse(body, url);
          // An engine that returned rows but honoured no `site:` in the query did
          // not answer it. Treat that like a block and move on, rather than hand
          // the caller ten off-target rows that will filter down to nothing and
          // read as "no matches".
          const { results, ignored } = enforceSiteOperator(query, parsed);
          if (ignored) {
            verdict = "blocked";
            continue;
          }
          if (results.length > 0) {
            // Rows that share NO vocabulary with the query are not an answer to
            // it. Observed 2026-09-14: an ATARC/federal-agency query came back as
            // ten rows about a distance calculator, another as Chinese-language
            // pizza pages -- all well-formed, all parsing cleanly, so
            // `results.length > 0` read as success. That is the worst failure
            // available, because the caller cannot tell it from a real answer.
            // Same mechanism as the `site:` case above (a shared residential exit
            // served results that are not answers to the query asked), so it gets
            // the same treatment: not an answer, try another exit or engine.
            if (serpResultsOffTopic(query, results)) {
              verdict = "offTopic";
              continue;
            }
            return { query, provider: p.id, results };
          }
          // Zero results, engine not blocked. This USED to return [] immediately,
          // which was wrong: one engine finding nothing is a much weaker claim
          // than every engine finding nothing, and the engines disagree in
          // practice. DuckDuckGo indexes `site:instagram.com` poorly and honestly
          // returns zero in ~2s, while Brave answers the same query with twenty
          // profiles -- so returning DDG's empty answer meant reporting "no
          // matches" for a query that plainly had them.
          //
          // So an honest zero escalates to the next ENGINE, and is only RETURNED
          // once every engine has agreed. It does NOT retry this engine from
          // another exit: the answer is the same from every IP, and burning the
          // pool to rediscover the same nothing is the exact cost the zero-hit
          // case exists to avoid.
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
      // Every engine that could answer said "nothing". THAT is a real empty
      // result, and returning it is honest -- unlike returning the first
      // engine's silence.
      if (honestlyEmpty.length > 0) {
        return { query, provider: honestlyEmpty[honestlyEmpty.length - 1]!, results: [] };
      }
      const detail = [
        blocked.length ? `blocked or unreachable: ${blocked.join(", ")}` : "",
        offTopic.length ? `answered off-topic (exit served results for another query): ${offTopic.join(", ")}` : "",
        unavailable.length ? `not configured: ${unavailable.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("; ");
      // The documented failure shape, matching hypercrawl_search on the MCP side
      // so one contract describes both surfaces. This used to throw, which the
      // façade rendered as a 500 carrying a prose string: a caller could tell
      // something went wrong but not what, and nothing machine-readable said
      // "blocked" as opposed to "your query is bad". `results: []` is present and
      // empty so a consumer reading `.results` still works; `blocked: true` is
      // how it learns that empty means failure, not absence.
      return {
        query,
        provider: provider ?? blocked[blocked.length - 1] ?? offTopic[offTopic.length - 1] ?? order[0]!,
        results: [],
        blocked: true,
        attempts,
        error: `no SERP provider could answer this query (${detail})`,
      };
    },
  };
}

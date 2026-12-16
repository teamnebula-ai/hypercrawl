import { isLinkedInUrl, isLinkedInDomain, assertNoLinkedInStorageState, LINKEDIN_PROFILE_REQUIRED, createSerpRelevanceJudgeFromEnv, shouldRetryForJev, pageDeadlineAt, type SerpRelevanceJudge } from "@hypercrawl/core";
/**
 * rest-wiring — build the REST façade's operations from the server deps, and the
 * OpenAPI document it serves. Keeps createRestFacade decoupled from the engine:
 * crawl/acquire/search here are thin adapters over deps.fetchHtml, the acquire
 * runner, and a SERP provider, each of which resolves the request tenant through
 * deps.tenantId's getter when run inside the façade's tenant context.
 */

import { assignAccountProxy } from "./account-proxy.js";
import { buildLinkedInSessionSeeder } from "./linkedin-seed.js";
import { buildSiteSessionSeeder, createSiteProfiles } from "./site-seed.js";
import { processSessionNoticeStore } from "./ops-tools.js";
import { extensionRing } from "./extension-metrics.js";
import type { CleanupStatus } from "./profile-cleanup.js";
import { recoverSerpTopic } from "./topic-recovery.js";
import {
  htmlToMarkdown,
  getSerpProvider,
  serpLooksBlocked,
  rankRelevantSerpResults,
  rankContextualSerpResults,
  normalizeSerpContext,
  serpResultsOffTopic,
  serpRowsOffTopic,
  envProxyPoolUrls,
  unresponsiveEngines,
  serpResultsDegraded,
  enforceSiteOperator,
  serpOptsFromEnv,
  searchBudgetFromEnv,
  serpProviderOrder,
  restSerpOrder,
  withDeadline,
  dataPathHealth,
  probeProxyEgress,
  ipRoyalBudgetHealth,
  isIpRoyalProxy,
  recordDataPathResult,
  runHealthChecks,
  summarizeHealth,
  type HealthReport,
  type SubsystemHealth,
  type SerpResult,
} from "@hypercrawl/core";
import { selectAccount, type PoolAccount } from "@hypercrawl/platforms";
import { AccountStore, InstagramReceiptStore, OrgAccountStore } from "@hypercrawl/registry";
import { handleInstagramAccounts, type OrgAccountStoreLike } from "./instagram-accounts.js";
import { openPinnedAccountBrowser, withAccountBrowser, type AccountBrowserDeps } from "./account-browser.js";
import { ledgerSpend } from "./spend-ledger.js";
import type { ReceiptStoreLike } from "./instagram-actions.js";
import { readViewerResult, healthAfter } from "./instagram-web.js";
import type { Browse } from "./instagram-executors.js";
import { storyActions } from "./instagram-story-actions.js";
import { friendshipActions } from "./instagram-friendship-actions.js";
import { dmActions } from "./instagram-dm.js";
import { createLinkedInVmProfiles, pageCookies } from "./guided-login.js";

/** The receipt store, built on first use so a server without a database still starts. */
function lazyReceipts(): ReceiptStoreLike {
  let store: InstagramReceiptStore | undefined;
  const get = () => (store ??= new InstagramReceiptStore());
  return {
    get: (t, k) => get().get(t, k),
    reserve: (i) => get().reserve(i),
    finish: (t, k, o) => get().finish(t, k, o),
    release: (t, k) => get().release(t, k),
    countSince: (t, a, since) => get().countSince(t, a, since),
  };
}
import { platformFetch, resolveProviderById } from "@hypercrawl/platforms";
import { buildAcquireRunner, type ServerDeps } from "./index.js";
import { REST_SEARCH_DEFAULT_MAX_RESULTS } from "./rest-facade.js";
import type { RestFacadeDeps } from "./rest-facade.js";
import { currentTenant } from "./tenant-context.js";
import {
  PublicSearchCache,
  SEARCH_CACHE_MAX_AGE_MS,
  searchStateKey,
  type PublicSearchAnswer,
} from "./public-search-cache.js";
import { SearchFailure, SearchMeasurement, elapsedMilliseconds } from "./search-measurement.js";
import { INSTAGRAM_PROFILE_URL_ERROR, InstagramReadError, isInstagramProfileUrl } from "./instagram-discovery.js";
import { traceAccountCaptures } from "./account-capture.js";
import { classifyCrawlError, classifyCrawlBody, fetchCrawlPage, type CrawlPage } from "./site-tools.js";
import { readPublicMarkdown } from "./public-crawl.js";
import { fetchPublicText } from "./public-fetch.js";
import { recordSearxngAttempt, searxngNodeUrl, searxngUpstreamHealth, validSearxngResponse } from "./searxng-health.js";

/** Each concurrent caller receives its own mutable response object. */
function cloneSearchResult<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface BuildRestFacadeOptions {
  serpRelevanceJudge?: SerpRelevanceJudge;
  /** Inject the account pool store (tests); omitted -> a lazily built DB-backed AccountStore. */
  accountStore?: Pick<AccountStore, "listAllMeta" | "put" | "deleteAccount">;
  /** Inject the org-dedicated Instagram account store (tests); omitted -> DB-backed. */
  orgAccountStore?: OrgAccountStoreLike;
  /** Inject the action receipt store (tests); omitted -> DB-backed. */
  receiptStore?: ReceiptStoreLike;
  /** Inject the account-pinned browser seams (tests); omitted -> DB lock + real browser. */
  accountBrowser?: AccountBrowserDeps;
  /** Resolve a raw API key to its tenant, or null. Omit only when authDisabled. */
  resolveTenant?: (apiKey: string) => Promise<{ tenantId: string; permissions?: string[] } | null>;
  authDisabled?: boolean;
  /** "Scrape this page" uploads; wired by the server only when run storage is enabled. */
  pageDatasets?: RestFacadeDeps["pageDatasets"];
  /** Override the readiness reporter (tests, or a deployment with extra probes). */
  health?: () => Promise<HealthReport>;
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
                  platform: { type: "string", description: "instagram | x | facebook | tiktok (LinkedIn uses current Chrome profile)" },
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
    "/v1/datasets": {
      post: {
        summary: "Save rows scraped from one page as a dataset (deleted after 72 hours)",
        description:
          "What the Collector's \"Scrape this page\" button calls. The rows become a dataset of the " +
          "key's tenant, readable with GET /v1/datasets/{datasetId} or hypercrawl_dataset_get. It expires 72 hours later: reads treat " +
          "it as gone at once and an hourly sweep deletes it. Rows are flat records of short " +
          "scalars; at most 2,000 rows of 64 fields, and the body at most 1 MiB.",
        requestBody: { required: true, content: { "application/json": { schema: {
          type: "object", required: ["sourceUrl", "title", "kind", "rows"],
          properties: { sourceUrl: { type: "string" }, title: { type: "string" }, kind: { type: "string" },
            rows: { type: "array", items: { type: "object" } } },
        } } } },
        responses: {
          "200": { description: "saved: datasetId, itemCount and expiresAt" },
          "400": { description: "malformed or oversized rows" },
          "401": { description: "bad API key" },
          "403": { description: "key lacks the datasets scope" },
          "503": { description: "run storage is not enabled on this server" },
        },
      },
    },
    "/v1/datasets/{datasetId}": {
      get: {
        summary: "Read one dataset's details",
        description:
          "The dataset's name, the run that produced it, how many items it holds, and when it was " +
          "created and expires (null when it never expires). A dataset of another tenant, an expired " +
          "page scrape, and an unknown id all answer 404.",
        parameters: [{ name: "datasetId", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        responses: {
          "200": { description: "datasetId, name, runId, itemCount, expiresAt and createdAt" },
          "401": { description: "bad API key" },
          "403": { description: "key lacks the datasets scope" },
          "404": { description: "no such dataset for this key's tenant" },
          "503": { description: "run storage is not enabled on this server" },
        },
      },
    },
    "/v1/datasets/{datasetId}/items": {
      get: {
        summary: "Read a page of a dataset's items, in order",
        description:
          "Items come back ordered by seq. `limit` defaults to 100 and is at most 1,000; `offset` " +
          "skips that many items. Page through with offset += limit until fewer than `limit` come back.",
        parameters: [
          { name: "datasetId", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 1000, default: 100 } },
          { name: "offset", in: "query", schema: { type: "integer", minimum: 0, default: 0 } },
        ],
        responses: {
          "200": { description: "datasetId, itemCount and items: [{ seq, data }]" },
          "400": { description: "limit or offset out of range" },
          "401": { description: "bad API key" },
          "403": { description: "key lacks the datasets scope" },
          "404": { description: "no such dataset for this key's tenant" },
          "503": { description: "run storage is not enabled on this server" },
        },
      },
    },
    "/v1/extension/events": {
      post: {
        summary: "Report how the Collector extension's saves and scrapes went",
        description:
          "The extension sends each attempt's flow, time taken and, when it failed, a reason from a fixed list. " +
          "Up to 50 events per call. hypercrawl_metrics shows the result under `extension.attempts`.",
        requestBody: { required: true, content: { "application/json": { schema: {
          type: "object", required: ["version", "events"],
          properties: { version: { type: "string" }, events: { type: "array", maxItems: 50, items: { type: "object" } } },
        } } } },
        responses: {
          "200": { description: "recorded: how many events were kept" },
          "400": { description: "malformed events" },
          "401": { description: "bad API key" },
        },
      },
    },
    "/v1/sessions": {
      post: {
        summary: "Store a signed-in browser's cookies for a domain",
        description:
          "What the Collector extension's \"Save <site> login\" button calls. Later crawls " +
          "of the domain and its subdomains load these cookies. Every cookie must belong to " +
          "the domain; an empty list is refused. For X, Instagram, Facebook and TikTok each " +
          "account is stored separately (by the site's user id), so one person's save never " +
          "replaces another's, and cookies without the site's login cookie are refused. " +
          "Encrypted at rest and never returned. LinkedIn is different: its cookies (li_at " +
          "required; li_a, JSESSIONID and the rest kept) and the browser's `userAgent` go only " +
          "into this tenant's persistent LinkedIn server profile behind its sticky residential " +
          "exit, which then opens the feed to confirm the login (422 and nothing kept when it " +
          "does not). Chrome and the server then share that LinkedIn session. When the server " +
          "has a profile directory, every other site's save also goes into this tenant's " +
          "persistent (domain, account) server profile with `userAgent` and optional " +
          "`localStorage`, confirmed by opening the site's root through the profile's sticky " +
          "exit; a sign-in page there is a 422 and nothing is kept. Without a profile directory " +
          "the same sign-in check runs before the row is written. A verified save emits a " +
          "session.saved notice (domain, cookie count, time) on hypercrawl_events.",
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
                  userAgent: { type: "string", description: "the saving browser's navigator.userAgent" },
                  localStorage: { type: "array", description: "not LinkedIn: up to 4 of the site's own https origins as {origin, localStorage: [{name, value}]}" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "saved (domain and counts only)" },
          "400": { description: "empty, malformed, foreign, or signed-out cookies" },
          "401": { description: "bad API key" },
          "403": { description: "key lacks the sessions scope" },
          "409": { description: "this tenant's server profile for the site is busy" },
          "422": { description: "the live sign-in check showed a sign-in page, or the check itself failed; nothing was stored" },
          "503": { description: "no session store, LinkedIn profile directory or residential exit is configured" },
        },
      },
      get: {
        summary: "List stored sessions (domain, account, cookie count, saved and failed times; never the cookies)",
        responses: { "200": { description: "the sessions" }, "401": { description: "bad API key" } },
      },
      delete: {
        summary: "Delete every stored login for one domain",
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
    "/v1/crawl/public": {
      post: {
        operationId: "post_v1_crawl_public",
        summary: "Read one anonymous public page as markdown",
        description: "Bounded anonymous HTTP GET only; no browser, saved sessions, scripts, or fallback. Requires the existing crawl permission.",
        requestBody: {
          required: true,
          content: { "application/json": { schema: {
            type: "object", required: ["url"], additionalProperties: false,
            properties: { url: { type: "string", format: "uri", maxLength: 2048 } },
          } } },
        },
        responses: {
          "200": { description: "the URL and public markdown" },
          "400": { description: "invalid body or nonpublic destination" },
          "401": { description: "bad API key" },
          "403": { description: "key lacks the crawl permission" },
          "502": { description: "unreadable, blocked, or unavailable upstream content" },
          "503": { description: "public crawl unavailable" },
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
                  waitUntil: {
                    type: "string",
                    enum: ["load", "domcontentloaded", "networkidle"],
                    description:
                      "Playwright navigation wait. Default domcontentloaded; EMPTY SPA shells automatically retry once with load (#230).",
                  },
                },
              },
            },
          },
        },
        responses: { "200": { description: "the page content with fetch and conversion timings" }, "401": { description: "bad API key" } },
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
                  searchTerms: { type: "array", items: { type: "string" }, deprecated: true },
                  limit: { type: "integer", minimum: 1, maximum: 100, default: 25, deprecated: true },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "{ profile, candidates, authenticated }",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    profile: { type: "object" },
                    candidates: {
                      type: "array",
                      deprecated: true,
                      description: "Always empty. HyperCrawl has no Instagram search; do not rely on it.",
                    },
                    authenticated: {
                      type: "boolean",
                      description: "False when the read ran logged out because no pooled account was healthy.",
                    },
                  },
                },
              },
            },
          },
          "401": { description: "bad API key" },
          "502": { description: "the profile could not be read; `{ error, code, retryable }`, codes in docs/error-codes.md" },
        },
      },
    },
    "/v1/instagram/accounts": {
      post: {
        summary: "Enroll an Instagram account that acts for one HyperScale org",
        description:
          "Scope `instagram_actions`. Needs `X-HyperScale-Org`, equal to `externalOrgId`. Creates an " +
          "unverified account pinned to its own sticky exit; no session yet. Off unless " +
          "HYPERCRAWL_INSTAGRAM_ACTIONS=1 (503 ACTIONS_DISABLED).",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object",
          required: ["externalOrgId", "externalRef"],
          properties: { externalOrgId: { type: "string" }, externalRef: { type: "string" },
            geo: { type: "object", properties: { country: { type: "string" }, region: { type: "string" }, city: { type: "string" } } } } } } } },
        responses: { "200": { description: "{ accountId, proxyGeo, health }" }, "503": { description: "ACTIONS_DISABLED or PROXY_ERROR" } },
      },
    },
    "/v1/instagram/accounts/{id}": {
      get: { summary: "Account health and identity", responses: { "200": { description: "{ accountId, health, igUserId, username, lastOkAt, cooldownUntil }" }, "404": { description: "unknown id, other tenant, or other org" } } },
      delete: { summary: "Delete the account, its session and its exit", responses: { "200": { description: "{ deleted: true }" }, "404": { description: "unknown id, other tenant, or other org" } } },
    },
    "/v1/instagram/accounts/{id}/login": {
      post: { summary: "Start a guided login behind the account's sticky exit (10 min, 3 per hour); takes no body and never a password",
        responses: { "200": { description: "{ loginId, loginUrl, expiresAt }" }, "429": { description: "LOGIN_LIMITED" } } },
    },
    "/v1/instagram/accounts/{id}/login/{loginId}": {
      get: { summary: "Guided login state", responses: { "200": { description: "{ state: waiting|saved|failed|expired, detail, expiresAt }" } } },
    },
    "/v1/instagram/accounts/{id}/verify": {
      post: { summary: "Read a canonical profile as this account through its exit and write health back",
        responses: { "200": { description: "{ ok, health, igUserId, username } or { ok: false, code: LOGIN_REQUIRED|PROXY_ERROR }" } } },
    },
    "/v1/instagram/accounts/{id}/followers": {
      post: { summary: "One page of a source account's followers, read as this account (cursor-paged, pageSize <= 50)",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["source"],
          properties: { source: { type: "object", properties: { username: { type: "string" }, igUserId: { type: "string" } } },
            cursor: { type: "string" }, pageSize: { type: "integer", minimum: 1, maximum: 50, default: 25 } } } } } },
        responses: { "200": { description: "{ ok, source, candidates: [{ igUserId, username, isPrivate, followsViewer, followedByViewer, hasStory }], nextCursor, exhausted, account } or { ok: false, code, retryable }" },
          "400": { description: "bad source, pageSize or cursor" }, "409": { description: "ACCOUNT_BUSY" } } },
    },
    "/v1/instagram/accounts/{id}/stories": {
      post: { summary: "A target's live Stories, read as this account without marking them seen",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["target"],
          properties: { target: { type: "object", properties: { igUserId: { type: "string" }, username: { type: "string" } } } } } } } },
        responses: { "200": { description: "{ ok, target, stories: [{ storyId, mediaType, takenAt, seen, caption, accessibilityCaption, stickerText }], account } or { ok: false, code, retryable }" },
          "400": { description: "bad target" }, "409": { description: "ACCOUNT_BUSY" } } },
    },
    "/v1/instagram/accounts/{id}/friendships": {
      post: { summary: "Whether each of up to 2 users follows this account, and whether it follows them; reads are paced",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["igUserIds"],
          properties: { igUserIds: { type: "array", minItems: 1, maxItems: 2, items: { type: "string" } } } } } } },
        responses: { "200": { description: "{ ok, statuses: [{ igUserId, followsViewer, followedByViewer }], account } or { ok: false, code, retryable }" },
          "400": { description: "bad igUserIds" }, "409": { description: "ACCOUNT_BUSY" } } },
    },
    "/v1/instagram/accounts/{id}/proxy": {
      post: { summary: "The account's pinned exit, for HyperScale's Unipile connect only",
        description: "Scope `instagram_proxy_read`, which a full-access key does not imply. Returns the exit's " +
          "credentials so Unipile's session uses the same IP. Off unless HYPERCRAWL_INSTAGRAM_ACTIONS=1.",
        responses: { "200": { description: "{ protocol: http | https | socks5, host, port, username?, password? }" },
          "403": { description: "key lacks instagram_proxy_read" }, "404": { description: "unknown account, tenant or org" },
          "503": { description: "ACTIONS_DISABLED, or PROXY_ERROR when the account has no usable exit" } } },
    },
    "/v1/instagram/accounts/{id}/actions": {
      post: { summary: "Take one Instagram action as this account; needs Idempotency-Key. Off unless HYPERCRAWL_INSTAGRAM_ACTIONS=1",
        description: "story_view, story_like: storyId. story_reply: storyId, text (one line, <= 200). follow, unfollow: " +
          "target.username. dm: target.igUserId, text (one line, <= 1000). Confirmed only on Instagram's receipt; ALREADY_DONE sends nothing.",
        responses: { "200": { description: "{ ok, status, code?, retryable?, receipt? } (codes in docs/error-codes.md)" },
          "422": { description: "IDEMPOTENCY_MISMATCH" }, "501": { description: "ACTION_NOT_IMPLEMENTED" }, "503": { description: "ACTIONS_DISABLED" } } },
    },
    "/v1/instagram/actions/{idempotencyKey}": {
      get: { summary: "The stored response for an action key", responses: { "200": { description: "the stored envelope, or { status: pending }" } } },
    },
    "/v1/search": {
      post: {
        summary: "Web search via a SERP provider",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["query"],
                properties: {
                  query: { type: "string" },
                  provider: { type: "string", enum: ["duckduckgo", "bing", "brave", "searxng", "serper"] },
                  maxResults: { type: "integer", minimum: 1, maximum: 20, default: 5 },
                  cache: {
                    type: "boolean",
                    default: true,
                    description: "Reuse successful nonempty SearXNG answers for at most 30 seconds; false bypasses and invalidates this entry",
                  },
                  context: {
                    type: "string",
                    maxLength: 2000,
                    description: "Brief task context used to rank ambiguous results; never changes site scope",
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "organic results, ranked and capped after relevance filtering" },
          "400": { description: "malformed query, provider, or maxResults" },
          "401": { description: "bad API key" },
          "500": { description: "no provider answered; includes safe timings and provider attempt outcomes" },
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

async function probePublicEgress(): Promise<SubsystemHealth> {
  try {
    if (!await fetchPublicText("https://example.com/", { signal: AbortSignal.timeout(2500) })) {
      return { status: "down", detail: "direct public fetch returned no text" };
    }
    return { status: "ok", detail: "direct public fetch reachable" };
  } catch {
    return { status: "down", detail: "direct public fetch unavailable" };
  }
}

function configuredProxy(env: NodeJS.ProcessEnv): string | undefined {
  const urls = [
    env.HYPERCRAWL_PROXY?.trim(),
    ...envProxyPoolUrls(env),
    env.HYPERCRAWL_RESIDENTIAL_PROXY?.trim(),
    ...Object.entries(env).filter(([key]) => /^HYPERCRAWL_NATIVE_PROXY(?:_|$)/.test(key))
      .map(([, value]) => value?.trim()),
  ].filter((url): url is string => Boolean(url));
  return urls.find((url) => isIpRoyalProxy(url, env)) ?? urls[0];
}

async function probeConfiguredProxy(proxy: string | undefined, env: NodeJS.ProcessEnv): Promise<SubsystemHealth> {
  if (isIpRoyalProxy(proxy, env)) {
    const budget = await ipRoyalBudgetHealth(env);
    if (budget.status === "degraded") return budget;
  }
  return probeProxyEgress(proxy, { env });
}

/**
 * Ask a configured SearXNG node for configuration, without running a search.
 * This is NODE liveness only. A real search can be billed by the configured
 * upstream, so polling health must never synthesize one. Search readiness comes
 * separately from bounded observations of actual traffic to this same node.
 */
export async function probeSearxng(
  baseUrl: string | undefined,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<SubsystemHealth> {
  const now = opts.now ?? Date.now;
  if (!baseUrl) return { status: "unconfigured", detail: "no HYPERCRAWL_SEARXNG_URL configured" };
  const node = searxngNodeUrl(baseUrl);
  if (!node) return { status: "down", detail: "invalid configured SearXNG node URL" };
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const started = now();
  const url = `${node}/config`;
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    const body = await res.text();
    const latencyMs = now() - started;
    if (!res.ok) {
      return { status: "down", detail: `searxng answered HTTP ${res.status}`, latencyMs, checkedAt: now() };
    }
    // Degraded, not down: the node answers, but its upstream engines are blocked.
    const unresponsive = unresponsiveEngines(body);
    if (unresponsive.length > 0) {
      return { status: "degraded", detail: `searxng upstream engines unresponsive: ${unresponsive.join(", ")}`, latencyMs: now() - started, checkedAt: now() };
    }
    const config: unknown = body.length <= 262_144 ? JSON.parse(body) : undefined;
    if (!config || typeof config !== "object" || !Array.isArray((config as { engines?: unknown }).engines) ||
      !(config as { engines: unknown[] }).engines.every(engine => engine !== null && typeof engine === "object" &&
        typeof (engine as { name?: unknown }).name === "string" && (engine as { name: string }).name.length > 0)) {
      return { status: "down", detail: "SearXNG node returned invalid configuration", latencyMs, checkedAt: now() };
    }
    return { status: "ok", detail: "SearXNG node configuration reachable; search readiness is passive", latencyMs, checkedAt: now() };
  } catch {
    return {
      status: "down",
      detail: "SearXNG node configuration unavailable",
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
/** Profile storage as a /health check: degraded when cleanup failed or could not get under budget. */
export function profileStorageHealth(last: CleanupStatus | undefined): { check: SubsystemHealth; report: Record<string, unknown> } {
  if (!last) return { check: { status: "unknown", detail: "profile storage cleanup has not run yet" }, report: { lastCleanup: null } };
  const checkedAt = Date.parse(last.at);
  if (!last.ok) return { check: { status: "degraded", detail: `profile storage cleanup failed: ${last.error}`, checkedAt }, report: { lastCleanup: last } };
  const detail = `${last.profileCount} profiles, ${last.totalBytes} of ${last.budgetBytes} bytes; last cleanup trimmed ${last.cacheTrimmedBytes} cache bytes, evicted ${last.evicted.length}, removed ${last.tempRemoved} browser temp folders` +
    (last.tempError ? `; browser temp sweep failed: ${last.tempError}` : "") +
    (last.lowDisk ? "; disk is below the free-space minimum" : last.overBudget ? "; still over budget (every remaining profile is in use or recently saved)" : "");
  return {
    check: { status: last.overBudget || last.lowDisk || last.tempError ? "degraded" : "ok", detail, checkedAt },
    report: { profileCount: last.profileCount, totalBytes: last.totalBytes, budgetBytes: last.budgetBytes, lastCleanup: last },
  };
}

export function buildHealthReporter(
  opts: {
    version?: string;
    env?: NodeJS.ProcessEnv;
    ttlMs?: number;
    budgetMs?: number;
    now?: () => number;
    probes?: Record<string, () => Promise<SubsystemHealth>>;
    /** The profile storage cleanup's last result (profile-cleanup.ts); absent when profiles are off. */
    profileStorage?: () => CleanupStatus | undefined;
  } = {},
): () => Promise<HealthReport> {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? 10_000;
  let cached: { at: number; node: string | undefined; checks: Record<string, SubsystemHealth> } | undefined;
  let inFlight: { node: string | undefined; pending: Promise<Record<string, SubsystemHealth>> } | undefined;

  const build = async (): Promise<Record<string, SubsystemHealth>> => {
    const env = opts.env ?? process.env;
    const proxy = configuredProxy(env);
    const active = opts.probes ?? {
      egress: proxy ? probePublicEgress : async () => ({ status: "unconfigured" as const }),
      proxy_egress: () => probeConfiguredProxy(proxy, env),
      searxng_node: () => probeSearxng(serpOptsFromEnv(env).searxngBaseUrl),
    };
    return runHealthChecks(active, { budgetMs: opts.budgetMs ?? 6_000 });
  };
  const report = (active: Record<string, SubsystemHealth>): HealthReport => {
    const env = opts.env ?? process.env;
    const checks: Record<string, SubsystemHealth> = {
      ...active,
      // Passive: what the real traffic did. See health.ts for why these are not
      // synthesized.
      searxng: searxngUpstreamHealth(serpOptsFromEnv(env).searxngBaseUrl, now()),
      search: dataPathHealth("search", { now: now() }),
      crawl: dataPathHealth("crawl", { now: now() }),
      acquire: dataPathHealth("acquire", { now: now() }),
    };
    const storage = opts.profileStorage ? profileStorageHealth(opts.profileStorage()) : undefined;
    if (storage) checks.profiles = storage.check;
    const readiness = Object.fromEntries(Object.entries(checks).filter(([name, check]) =>
      name !== "searxng_node" || check.status !== "ok"));
    const proxyStatus = checks.proxy_egress?.status;
    // Browser/search observations can use the proxy. While it is unavailable,
    // public readiness depends on the actual direct fetch probe.
    const critical = proxyStatus === "down" || proxyStatus === "degraded" ? ["egress"] : CRITICAL_SUBSYSTEMS;
    return {
      ...summarizeHealth(readiness, critical),
      checks,
      ...(opts.version ? { version: opts.version } : {}),
      ...(storage ? { profileStorage: storage.report } : {}),
    };
  };

  return async () => {
    const node = searxngNodeUrl(serpOptsFromEnv(opts.env ?? process.env).searxngBaseUrl);
    // Cache only cheap ACTIVE probes. Passive timestamps must age on every poll,
    // and a changed configured node must never inherit another node's liveness.
    if (cached && cached.node === node && now() - cached.at < ttlMs) return report(cached.checks);
    // Collapse concurrent polls onto one pass rather than probing per caller.
    if (!inFlight || inFlight.node !== node) {
      const pending = build();
      inFlight = { node, pending };
    }
    const flight = inFlight;
    try {
      const checks = await flight.pending;
      if (searxngNodeUrl(serpOptsFromEnv(opts.env ?? process.env).searxngBaseUrl) !== node) {
        return report({ ...checks, searxng_node: { status: "unknown", detail: "configured SearXNG node changed during liveness probe" } });
      }
      cached = { at: now(), node, checks };
      return report(checks);
    } finally { if (inFlight === flight) inFlight = undefined; }
  };
}

export function buildRestFacadeDeps(
  deps: ServerDeps,
  opts: BuildRestFacadeOptions
): RestFacadeDeps {
  const acquireRunner = buildAcquireRunner(deps);
  const linkedInProfiles = createLinkedInVmProfiles(process.env);
  const siteProfiles = createSiteProfiles(process.env);
  const searchCache = new PublicSearchCache();
  const serpRelevanceJudge = opts.serpRelevanceJudge ?? createSerpRelevanceJudgeFromEnv(process.env);
  const searchInFlight = new Map<string, Promise<unknown>>();
  // Lazy: constructing it reaches for DATABASE_URL, and a deployment without a
  // registry should still serve crawl/acquire/search rather than fail at wiring.
  let store: AccountStore | undefined;
  const accountStore = opts.accountStore ?? {
    listAllMeta: (tenantId: string) => (store ??= new AccountStore()).listAllMeta(tenantId),
    put: (input: Parameters<AccountStore["put"]>[0]) => (store ??= new AccountStore()).put(input),
    deleteAccount: (tenantId: string, platform: string, label: string) =>
      (store ??= new AccountStore()).deleteAccount(tenantId, platform, label),
  };
  let orgStore: OrgAccountStore | undefined;
  const orgAccountStore: OrgAccountStoreLike = opts.orgAccountStore ?? {
    enroll: (input) => (orgStore ??= new OrgAccountStore()).enroll(input),
    get: (tenantId, id) => (orgStore ??= new OrgAccountStore()).get(tenantId, id),
    remove: (tenantId, id) => (orgStore ??= new OrgAccountStore()).remove(tenantId, id),
    listPins: (tenantId) => accountStore.listAllMeta(tenantId),
  };
  const org = () => (orgStore ??= new OrgAccountStore());
  const accountBrowser: AccountBrowserDeps = opts.accountBrowser ?? {
    store: {
      get: (t, id) => org().get(t, id),
      getSession: (t, id) => org().getSession(t, id),
      markVerified: (t, id, v) => org().markVerified(t, id, v),
      markLoginRequired: (t, id) => org().markLoginRequired(t, id),
      refreshSession: (t, id, state) => org().refreshSession(t, id, state),
      // Durable leases (account_leases): one holder per account across processes.
      acquireLease: (req) => org().acquireLease(req),
      heartbeatLease: (lease, ttlMs, now) => org().heartbeatLease(lease, ttlMs, now),
      releaseLease: (lease, outcome, now) => org().releaseLease(lease, outcome, now),
    },
    lock: (key, fn) => org().withLock(key, fn),
    // Exactly the account's exit: no resolveNativeProxy, so no shared fallback.
    open: async (o) => {
      const { page, close } = await openPinnedAccountBrowser(o);
      return { page, close, cookies: () => pageCookies(page) };
    },
  };
  const browse: Browse = (t, id, op, classify) => withAccountBrowser(accountBrowser, t, id, op, classify);
  return {
    instagramAccounts: (req) => handleInstagramAccounts(req, {
      store: orgAccountStore, env: process.env, tenantId: () => deps.tenantId,
      ...(deps.guidedLogin ? { login: deps.guidedLogin } : {}),
      // A public profile scrape is not an authentication test. Read the actual
      // current viewer and protected self settings through its pinned browser, matching its jar.
      verify: async (tenantId, accountId) => {
        try {
          const out = await withAccountBrowser(accountBrowser, tenantId, accountId,
            readViewerResult, (v) => healthAfter(v.ok ? undefined : v.code), (v) => v.ok ? v : null);
          if (!out.ok) return out;
          return out.value.ok ? { ok: true, value: true } : { ok: false, code: out.value.code };
        } catch {
          console.warn("[instagram-verify] account browser unavailable");
          return { ok: false, code: "PROXY_ERROR" };
        }
      },
      browse,
      // Each action type arrives with its own PR (H8-H11); a type with no
      // executor answers 501. All behind HYPERCRAWL_INSTAGRAM_ACTIONS.
      actions: { receipts: opts.receiptStore ?? lazyReceipts(), executors: { ...storyActions(browse), ...friendshipActions(browse), ...dmActions(browse) } },
    }),
    // Only wired when the caller supplies it (a DB is configured). Absent -> the
    // façade returns an explicit 503 on authed routes ("auth unavailable"),
    // rather than a misleading 401 or an omitted-resolver 500.
    ...(opts.resolveTenant ? { resolveTenant: opts.resolveTenant } : {}),
    ...(opts.authDisabled ? { authDisabled: true } : {}),
    ...(opts.pageDatasets ? { pageDatasets: opts.pageDatasets } : {}),
    health: opts.health ?? buildHealthReporter({ ...(deps.version ? { version: deps.version } : {}) }),
    openApiSpec: REST_OPENAPI_SPEC,
    // The Collector extension's push target. All three or none: a store that
    // can write but not list or delete would leave a login nobody can revoke.
    ...(deps.authImport && deps.authList && deps.authDelete
      ? { sessions: { save: async (domain, cookies) => {
          if (isLinkedInDomain(domain)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
          assertNoLinkedInStorageState({ cookies });
          return deps.authImport!(domain, cookies);
        }, list: deps.authList, remove: deps.authDelete,
        ...(deps.authMarkProfile ? { markProfile: deps.authMarkProfile } : {}) } }
      : {}),
    ...(deps.verifySession ? { verifySession: deps.verifySession } : {}),
    onSessionSaved: (notice) => {
      processSessionNoticeStore().for(deps.tenantId).push({
        kind: "session.saved",
        domain: notice.domain,
        cookieCount: notice.cookieCount,
        savedAt: notice.savedAt,
        verified: true,
      });
    },
    recordExtensionAttempts: (samples) => {
      const ring = extensionRing(deps.tenantId);
      for (const sample of samples) ring.attempt(sample);
    },
    // "Save <site> login" for every other site also seeds the tenant's
    // (domain, account) server profile. Off unless a profile directory is set.
    ...(siteProfiles ? { siteSession: buildSiteSessionSeeder(siteProfiles, () => deps.tenantId) } : {}),
    // "Also use this login in the account pool" (opt-in per save).
    ...(deps.enrollPoolAccount ? { enrollPool: deps.enrollPoolAccount } : {}),
    // "Save LinkedIn login": into the tenant's persistent server profile only,
    // never the sessions table above. Off unless HYPERCRAWL_LINKEDIN_PROFILE_DIR is set.
    ...(linkedInProfiles ? { linkedInSession: buildLinkedInSessionSeeder(linkedInProfiles, () => deps.tenantId) } : {}),
    // crawl and acquire report their real outcomes to the health surface. They
    // are far too expensive to synthesize on a probe -- one acquire of
    // example.com took 383s on hypercrawl-vm with the egress proxy 407ing -- so
    // the traffic the server already serves IS the check. Without this, a
    // browser path that fails on every request still reads as healthy.
    crawlPublic: async (url) => ({ url, markdown: await readPublicMarkdown(url) }),
    crawl: async (url, { format, waitUntil, budgetMs }) => {
      // TMN-1813: distinguishable failure modes. A raw throw here used to give
      // the caller a 500 with a stringy body, so a challenge page and a DNS
      // failure looked the same downstream and the audit could not tell them
      // apart. Now the handler classifies the failure into one of the codes in
      // docs/error-codes.md and returns a structured envelope alongside the
      // usual 200. The success shape ({url, markdown} / {url, html}) is
      // unchanged. Also runs classifyCrawlBody on a successful fetch so an
      // interstitial served with 200 is not returned as if it were content.
      // Video pages: when a YouTube / HTML5 player is present, transcript or
      // frames can rescue what would otherwise be an EMPTY shell.
      // #230: honor waitUntil and auto-retry EMPTY SPA shells with `load`.
      const started = performance.now();
      let html: string;
      let page: CrawlPage;
      let fetchMs = 0;
      try {
        const fetchStarted = performance.now();
        // fetchPage keeps the document status and the ladder's blocked flag for the body check.
        const fetchPage = deps.fetchPage;
        page = await fetchCrawlPage(fetchPage
          ? async (u, o) => {
              const p = await fetchPage(u, o);
              return { html: p.html, blocked: p.blocked, ...(p.status !== undefined ? { status: p.status } : {}) };
            }
          : async (u, o) => ({ html: await deps.fetchHtml(u, o) }), url, {
          ...(waitUntil ? { waitUntil } : {}),
          // The caller's budget, else the default page budget; null only when that is set to 0.
          deadlineAt: pageDeadlineAt(budgetMs),
        });
        html = page.html;
        fetchMs = elapsedMilliseconds(fetchStarted, performance.now());
      } catch (err) {
        const envelope = classifyCrawlError(err);
        recordDataPathResult("crawl", false, envelope.error);
        return { url, blocked: true, ...envelope, timings: { totalMs: elapsedMilliseconds(started, performance.now()), fetchMs, convertMs: 0 } };
      }
      const bodyProblem = classifyCrawlBody(html, {
        url,
        ...(page.status !== undefined ? { status: page.status } : {}),
        ...(page.blocked !== undefined ? { blocked: page.blocked } : {}),
      });
      const { crawlWithVideoEnrichment } = await import("./crawl-video.js");
      const enriched = format === "html"
        ? null
        : await crawlWithVideoEnrichment(html, url).catch(() => null);
      if (bodyProblem && bodyProblem.code !== "EMPTY") {
        recordDataPathResult("crawl", false, bodyProblem.error);
        return { url, blocked: true, ...bodyProblem, timings: { totalMs: elapsedMilliseconds(started, performance.now()), fetchMs, convertMs: 0 } };
      }
      // EMPTY from classifyCrawlBody (true empty shell OR soft-404 boilerplate) may only
      // be rescued by real video enrichment — not by "usable" markdown alone. Soft-404
      // pages have hundreds of chars of error-page prose that crawlHasUsableContent
      // would otherwise treat as success (#230 lincoln /en-us/company).
      if (bodyProblem?.code === "EMPTY" && !enriched?.video) {
        recordDataPathResult("crawl", false, bodyProblem.error);
        return { url, blocked: true, ...bodyProblem, timings: { totalMs: elapsedMilliseconds(started, performance.now()), fetchMs, convertMs: 0 } };
      }
      if (!bodyProblem && enriched && !enriched.usable && !htmlToMarkdown(html).trim()) {
        recordDataPathResult("crawl", false, "upstream answered 200 but the body had no usable content");
        return {
          url,
          blocked: true,
          code: "EMPTY" as const,
          retryable: false,
          error: "upstream answered 200 but the body had no usable content",
          timings: { totalMs: elapsedMilliseconds(started, performance.now()), fetchMs, convertMs: 0 },
        };
      }
      recordDataPathResult("crawl", true);
      await deps.registry.recordRequest(deps.tenantId, new URL(url).hostname, "ok").catch(() => {});
      const convertStarted = performance.now();
      if (format === "html") {
        return { url, html, pageClass: "content" as const, timings: { totalMs: elapsedMilliseconds(started, performance.now()), fetchMs, convertMs: elapsedMilliseconds(convertStarted, performance.now()) } };
      }
      const markdown = enriched?.markdown ?? htmlToMarkdown(html);
      return {
        url,
        markdown,
        pageClass: "content" as const,
        ...(enriched?.video ? { video: enriched.video } : {}),
        timings: { totalMs: elapsedMilliseconds(started, performance.now()), fetchMs, convertMs: elapsedMilliseconds(convertStarted, performance.now()) },
      };
    },
    platform: async ({ platform, capability, url, limit, purpose }) => {
      if (platform.toLowerCase() === "linkedin" || (url && isLinkedInUrl(url))) {
        return { blocked: true, reason: "LinkedIn structured API capture is disabled. Use hypercrawl_linkedin_read for current-profile page content." };
      }
      const provider = resolveProviderById(platform);
      if (!provider) return { blocked: true, reason: `no provider "${platform}"` };
      if (!(provider.capabilities as readonly string[]).includes(capability)) {
        return { blocked: true, reason: `"${platform}" does not support "${capability}"; supports ${provider.capabilities.join(", ")}` };
      }
      const unavailable: string[] = [];
      // The same capture seams the hypercrawl_platform tool uses, so a pooled
      // login (account-aware capture) is picked exactly as it is over MCP.
      const result = await platformFetch(
        { capability: capability as Parameters<typeof platformFetch>[0]["capability"], url, input: { platform }, ...(limit ? { limit } : {}), ...(purpose ? { purpose } : {}) },
        {
          onUnavailable: (reason) => unavailable.push(reason),
          ...(deps.browserCapture ? { browserCapture: deps.browserCapture } : {}),
          ...(deps.browserCaptureAll ? { browserCaptureAll: deps.browserCaptureAll } : {}),
          ...(deps.browserRenderHtml ? { browserRenderHtml: deps.browserRenderHtml } : {}),
          ...deps.readRouting,
        },
      );
      // A loud miss, never an empty success: the caller must tell "unreadable" from "no posts".
      return result ?? { blocked: true, reason: unavailable.join("; ") || "no result (login-walled or no pooled account)" };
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
        // Additive #230 attribution: per-rung ledger without changing success shape.
        ...(Array.isArray(o.attempts) ? { attempts: o.attempts } : {}),
        ...(envelope ? { code: envelope.code, retryable: envelope.retryable } : {}),
      };
    },
    instagramDiscover: async (referenceUrl, { searchTerms: _searchTerms, limit: _limit }) => {
      if (!isInstagramProfileUrl(referenceUrl)) throw new Error(INSTAGRAM_PROFILE_URL_ERROR);
      // The provider short-circuits to its own browser + residential proxy on
      // purpose: Instagram authwalls the cheap fetch tiers. deps carries the
      // capture seams already wired for the MCP surface, so the façade reuses
      // them rather than standing up a second browser stack.
      //
      // The capture seams fall back to an anonymous browser when no pooled
      // account is healthy, and say nothing. The trace reports it, so the
      // response carries `authenticated` instead of passing a logged-out read
      // off as a logged-in one.
      let traced: { value: Awaited<ReturnType<typeof platformFetch>>; authenticated: boolean };
      try {
        traced = await traceAccountCaptures(() => platformFetch(
          { url: referenceUrl, capability: "profile" },
          {
            ...(deps.browserCapture ? { browserCapture: deps.browserCapture } : {}),
            ...(deps.browserCaptureAll ? { browserCaptureAll: deps.browserCaptureAll } : {}),
            ...(deps.browserRenderHtml ? { browserRenderHtml: deps.browserRenderHtml } : {}),
          },
        ));
      } catch (err) {
        // A failed read used to escape as a 500 "internal error". Classify it,
        // log the raw error (it can carry a proxy URL with credentials), and
        // return only the code.
        console.error("instagram discover: profile read failed", err);
        const { code, retryable } = classifyCrawlError(err);
        throw new InstagramReadError(code, retryable, `instagram profile could not be read (${code})`);
      }
      const record = traced.value?.records?.[0];
      if (!record) {
        // Distinguish "we could not read it" from "it is empty". The caller
        // treats a non-200 as a discovery failure and says so, rather than
        // analysing a blank profile and producing a confident wrong answer.
        throw new InstagramReadError("PROFILE_UNAVAILABLE", true, `instagram profile unavailable for ${referenceUrl}`);
      }
      // `candidates` is deprecated and always empty: the provider exposes no
      // Instagram search, and a scored candidate costs a proxied page load
      // each. Follower harvesting replaces it (design: hyperscale#497, H6).
      return {
        profile: toDiscoveryProfile((record.fields ?? {}) as Record<string, unknown>, record.id),
        candidates: [],
        authenticated: traced.authenticated,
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
      // An org-dedicated account is listed but never counted as available: the
      // shared pool cannot select it (AccountStore.listMeta leaves it out).
      const metas = await accountStore.listAllMeta(deps.tenantId);
      const pooled = metas.filter((m) => !m.dedicated);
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
            available: platform !== "linkedin" && selectAccount(forPlatform.filter((m) => !m.dedicated) as readonly PoolAccount[], platform, now) !== null,
            accounts: forPlatform.map((m) => ({
              label: m.label,
              health: m.health,
              banCount: m.banCount,
              lastOkAt: m.lastOkAt ?? null,
              cooldownUntil: m.cooldownUntil ?? null,
              proxyHost: proxyHost(m.proxyUrl),
              // Lease status (read-only): held right now, by what, until when; strikes; re-auth.
              leased: m.leaseExpiresAt !== undefined && m.leaseExpiresAt > now,
              leasePurpose: m.leaseExpiresAt !== undefined && m.leaseExpiresAt > now ? m.leasePurpose ?? null : null,
              leaseExpiresAt: m.leaseExpiresAt !== undefined && m.leaseExpiresAt > now ? m.leaseExpiresAt : null,
              lastLeasedAt: m.lastLeasedAt ?? null,
              strikes: m.strikes ?? 0,
              reauthRequired: m.reauthRequired ?? false,
            })),
          };
        }),
        // Stated plainly so an empty pool reads as a cause, not an absence.
        authenticatedCaptureAvailable: platforms.some(
          (p) => p !== "linkedin" &&
            selectAccount(
              pooled.filter((m) => m.platform === p) as readonly PoolAccount[],
              p,
              now,
            ) !== null,
        ),
      };
    },

    enrollAccount: async (input) => {
      if (input.platform.toLowerCase() === "linkedin") throw new Error(LINKEDIN_PROFILE_REQUIRED);
      assertNoLinkedInStorageState(input.storageState);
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
      // Same identity rules as guided login: "twitter" is stored as "x" (what the
      // pool selects by), and a session without an explicit proxy gets its own
      // sticky residential exit instead of the shared crawling one.
      const platform = input.platform === "twitter" ? "x" : input.platform;
      const proxyUrl = input.proxyUrl ?? assignAccountProxy({
        env: process.env, tenantId: deps.tenantId, platform, label: input.label,
        existing: await accountStore.listAllMeta(deps.tenantId),
      });
      await accountStore.put({
        tenantId: deps.tenantId,
        platform,
        label: input.label,
        storageState: input.storageState as { cookies: unknown[]; origins: unknown[] },
        health: "healthy",
        proxyUrl,
      });
    },
    deleteAccount: (platform, label) =>
      accountStore.deleteAccount(deps.tenantId, platform, label),

    search: async (query, { provider, maxResults = REST_SEARCH_DEFAULT_MAX_RESULTS, context, cache }) => {
      const measurement = new SearchMeasurement();
      // ESCALATE ACROSS ENGINES, and never report a block as an empty result.
      //
      // This used to call one provider and return `p.parse(...)` verbatim. When
      // DuckDuckGo rate-limits a datacenter IP it still answers 200 with an
      // interstitial, which parses to zero organic results -- so the route
      // returned `{ results: [] }` and a blocked engine was indistinguishable
      // from a query that genuinely matched nothing. Observed on hypercrawl-vm:
      // every query, including bare "coffee", came back empty in ~31s.
      //
      // serp.ts exports serpLooksBlocked for exactly this and nothing was
      // calling it. The three outcomes are now distinct:
      //   results found            -> return them
      //   zero, engine NOT blocked -> genuinely empty, return [] honestly
      //   zero, engine blocked     -> try the next engine
      // and if every engine is blocked we THROW, because "" is a lie the caller
      // cannot detect and would cache as a real answer.
      // A configured SearXNG node leads unless the caller selects a provider.
      // Site queries then try Bing RSS and DuckDuckGo Lite before
      // browser-backed providers. Keep the original query and validate each
      // returned host: an engine echoing `site:` is not evidence it obeyed it.
      //
      // AND IT ANSWERS INSIDE A BUDGET. Escalation had no clock: four engines,
      // each a real browser navigation with its own 30s timeout, so a blocked
      // engine set cost ~90s and the caller's read timeout always fired first.
      // The server had the whole diagnosis -- which engines, blocked how -- and
      // never got to say it. Every rung below is now bounded, and the ladder
      // stops climbing when the budget is gone rather than when it runs out of
      // engines.
      const serpOpts = serpOptsFromEnv(process.env);
      const contextHint = normalizeSerpContext(context);
      const configuration = JSON.stringify([
        serpOpts,
        process.env.HYPERCRAWL_PROXIES,
        process.env.HYPERCRAWL_PROXY_TEMPLATE,
        process.env.HYPERCRAWL_PROXY_POOL_SIZE,
      ]);
      const key = searchStateKey(
        currentTenant() ?? deps.tenantId,
        query,
        provider,
        maxResults,
        contextHint,
        configuration,
      );
      if (cache === false) {
        measurement.measureSync("cache", () => searchCache.delete(key));
      } else {
        const hit = measurement.measureSync("cache", () => searchCache.get(key));
        if (hit) {
          recordDataPathResult("search", true);
          return {
            ...hit.answer,
            cache: { status: "hit", ageMs: hit.ageMs, maxAgeMs: SEARCH_CACHE_MAX_AGE_MS },
            ...measurement.snapshot(),
          };
        }
      }
      const finish = (answer: PublicSearchAnswer, cacheable: boolean) => {
        const stored = cache !== false && cacheable && measurement.measureSync("cache", () => searchCache.put(key, answer));
        return {
          ...answer,
          cache: {
            status: cache === false ? "bypass" : stored ? "miss" : "uncached",
            ...(stored ? { ageMs: 0, maxAgeMs: SEARCH_CACHE_MAX_AGE_MS } : {}),
          },
          ...measurement.snapshot(),
        };
      };
      const flightKey = `${key}:${cache === false ? "bypass" : "cached"}`;
      const existing = searchInFlight.get(flightKey);
      if (existing) return cloneSearchResult(await existing);
      const pending = (async () => {
      // The original query remains the relevance and site-scope authority.
      // Context only helps the provider retrieve and rank the user's task.
      const providerQuery = contextHint ? `${query} ${contextHint}` : query;
      const budget = searchBudgetFromEnv(process.env);
      const deadline = Date.now() + budget.totalMs;
      /** Time left for the next engine: never more than its own cap. */
      const engineBudget = (): number => Math.min(budget.perEngineMs, deadline - Date.now());
      const order = restSerpOrder(query, {
        searxngConfigured: Boolean(serpOpts.searxngBaseUrl),
        serperConfigured: Boolean(serpOpts.serperApiKey),
        ...(provider ? { preferred: provider } : {}),
      });
      const blocked: string[] = [];
      const offTopic: string[] = [];
      const degraded: string[] = [];
      const unavailable: string[] = [];
      const honestlyEmpty: string[] = [];
      const untried: string[] = [];
      const contextualCandidates: Array<{ provider: string; result: SerpResult; index: number }> = [];
      let ranOutOfTime = false;
      for (const id of order) {
        const p = getSerpProvider(id);
        if (!p) continue;
        if (engineBudget() <= 0) {
          // Out of clock. Record what we never got to, so the error names the
          // difference between "we tried it and it failed" and "we never asked".
          ranOutOfTime = true;
          untried.push(id);
          measurement.attempt(id, "untried");
          continue;
        }
        const attemptStarted = performance.now();
        let url: string;
        try {
          // searchUrl THROWS for a provider that needs configuration it does
          // not have (searxng wants a base URL). Skipping it is right, and it
          // must not be counted as "blocked" -- an unconfigured engine is an
          // operator choice, a blocked one is an engine refusing us, and
          // conflating them would send someone hunting the wrong problem.
          url = p.searchUrl(providerQuery, serpOpts);
        } catch {
          unavailable.push(id);
          measurement.attempt(id, "unconfigured", attemptStarted);
          continue;
        }
        const poolSize = envProxyPoolUrls(process.env).length;
        // Engines rate-limit by exit IP, so a block is a property of the exit. For an
        // HTML engine with a rotation pool, the next attempt leaves from another exit.
        const maxAttempts = !p.json && poolSize > 1 ? Math.min(3, poolSize) : 1;
        let body = "";
        let transportFailed = false;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          try {
            // JSON providers use a plain GET. HTML providers first try their
            // guarded anonymous endpoint, when available, then the existing
            // browser path within the same engine budget.
            //
            // The signal is p.json, NOT the provider id. deps.fetchHtml is right
            // for public engines, which block datacenter IPs, and wrong for a
            // private JSON node two ways: the proxy cannot route its loopback
            // address, and a browser wraps the JSON in <pre> so the parse fails --
            // which is why the first SearXNG deploy fell through to Brave. Keying
            // on p.json rather than `id === "searxng"` means a second JSON
            // provider gets this right for free, and it matches how the MCP search
            // path (site-tools.ts) already decides.
            //
            // BOTH RUNGS ARE ON A CLOCK. The plain fetch had no timeout at all, so
            // a SearXNG node that accepted the connection and then hung would hang
            // the whole request forever -- and it is tried FIRST. The browser rung
            // gets the remaining budget as its navigation timeout, which cancels
            // the page load rather than merely abandoning the wait.
            const ms = engineBudget();
            body = await measurement.measure("provider", () => p.json
              ? fetch(url, { ...(p.request?.(providerQuery, serpOpts) ?? {}), signal: AbortSignal.timeout(ms),
                ...(p.id === "searxng" ? { redirect: "error" as const } : {}) }).then((r) => {
                // A provider error page can contain rows; never treat those rows
                // as a successful cache candidate. Keep compatibility with the
                // tiny response doubles used by older callers by rejecting only
                // an explicitly false `ok` value.
                if (r.ok === false) throw new Error(`SERP HTTP ${r.status}`);
                return r.text();
              })
              : withDeadline(deps.fetchHtml(url, { timeoutMs: ms }), ms, id));
          } catch {
            if (p.id === "searxng") recordSearxngAttempt({
              configuredBaseUrl: serpOpts.searxngBaseUrl, requestedBaseUrl: serpOpts.searxngBaseUrl,
            });
            // An engine that will not answer is as unusable as one that blocks.
            blocked.push(id);
            measurement.attempt(id, "transport_error", attemptStarted);
            transportFailed = true;
            break;
          }
          const retryFromNextExit = attempt + 1 < maxAttempts &&
            serpLooksBlocked(body, p.parse(body, url), { json: p.json });
          if (!retryFromNextExit) break;
        }
        if (transportFailed) {
          blocked.push(id);
          continue;
        }
        if (p.id === "searxng" && !validSearxngResponse(body)) {
          recordSearxngAttempt({ configuredBaseUrl: serpOpts.searxngBaseUrl,
            requestedBaseUrl: serpOpts.searxngBaseUrl, body });
          blocked.push(id);
          measurement.attempt(id, "blocked", attemptStarted, 0, 0);
          continue;
        }
        const parsed = measurement.measureSync("filter", () => p.parse(body, url));
        // An engine that returned rows but honoured no `site:` in the query did
        // not answer it. Treat that like a block and move on, rather than hand
        // the caller ten off-target rows that will filter down to nothing and
        // read as "no matches".
        const scoped = measurement.measureSync("filter", () => enforceSiteOperator(query, parsed));
        // Apply the same deterministic provider-row guard used by MCP before
        // returning anything. Ranking also removes weaker/off-topic rows from
        // mixed responses; the explicit aggregate check keeps a provider that
        // returned only junk on the fallback ladder instead of treating junk as
        // a successful answer.
        const providerOffTopic = measurement.measureSync("filter", () => serpRowsOffTopic(query, scoped.results));
        const results = scoped.results;
        const ignored = scoped.ignored;
        if (p.id === "searxng") recordSearxngAttempt({
          configuredBaseUrl: serpOpts.searxngBaseUrl, requestedBaseUrl: serpOpts.searxngBaseUrl, body,
          accepted: !ignored && !providerOffTopic && !(scoped.results.length > 0 && results.length === 0) &&
            !serpLooksBlocked(body, parsed, { json: true }),
        });
        if (ignored) {
          blocked.push(id);
          measurement.attempt(id, "off_topic", attemptStarted, parsed.length, 0);
          continue;
        }
        if (providerOffTopic || (scoped.results.length > 0 && results.length === 0)) {
          contextualCandidates.push(...scoped.results.map((result, index) => ({ provider: p.id, result, index })));
          blocked.push(id);
          (serpResultsDegraded(query, scoped.results) ? degraded : offTopic).push(id);
          measurement.attempt(id, "off_topic", attemptStarted, parsed.length, 0);
          continue;
        }
        if (results.length > 0) {
          if (serpRelevanceJudge) {
            const relevance = await serpRelevanceJudge.assess(query, results, Math.min(3_000, engineBudget()));
            ledgerSpend(deps.recordSpend, "serp_judge", deps.tenantId, relevance.costUsd);
            if (shouldRetryForJev(relevance)) {
              blocked.push(id);
              continue;
            }
          }
          measurement.attempt(id, "results", attemptStarted, parsed.length, results.length);
          const recovered = contextHint || p.id !== "searxng" ? { results, addedCount: 0 }
            : await recoverSerpTopic(query, results, engineBudget(), measurement, async (query, signal) => {
              const response = await fetch(p.searchUrl(query, serpOpts), { signal, redirect: "error" });
              if (response.ok === false) throw new Error("SearXNG recovery unavailable");
              return response.text();
            }, result => recordSearxngAttempt({ configuredBaseUrl: serpOpts.searxngBaseUrl,
              requestedBaseUrl: serpOpts.searxngBaseUrl, ...result }));
          recordDataPathResult("search", true);
          return finish(
            { query, provider: p.id, results: recovered.results.slice(0, maxResults),
              ...(recovered.addedCount > 0 ? { topicRecovery: { provider: "searxng" as const, addedCount: recovered.addedCount } } : {}) },
            p.id === "searxng" && p.json === true,
          );
        }
        // Zero results, engine not blocked. This USED to return [] immediately,
        // which was wrong: one engine finding nothing is a much weaker claim
        // than every engine finding nothing, and the engines disagree in
        // practice. DuckDuckGo indexes `site:instagram.com` poorly and honestly
        // returns zero in ~2s, while Brave answers the same query with twenty
        // profiles -- so returning DDG's empty answer meant reporting "no
        // matches" for a query that plainly had them.
        //
        // So an honest zero now escalates too, and is only RETURNED once every
        // engine has agreed. That costs a few extra fetches on a genuinely
        // empty query, which is the rarer case and the cheaper mistake.
        if (!serpLooksBlocked(body, parsed, { json: p.json })) {
          honestlyEmpty.push(id);
          measurement.attempt(id, "empty", attemptStarted, parsed.length, 0);
          continue;
        }
        blocked.push(id);
        measurement.attempt(id, "blocked", attemptStarted, parsed.length, 0);
      }
      // The last engine can consume the remaining budget without another loop
      // iteration to notice it. Preserve that timeout diagnosis too.
      ranOutOfTime ||= Date.now() >= deadline;
      // Every engine that could answer said "nothing". THAT is a real empty
      // result, and returning it is honest -- unlike returning the first
      // engine's silence.
      //
      // Only when the ladder actually FINISHED, though. An empty answer produced
      // by running out of clock is not agreement, it is an unfinished search --
      // returning [] there would be the same lie in a new costume.
      //
      // An engine can have useful context without carrying every query token in
      // one field. Before reporting a hard failure, rank those rejected rows
      // across the ladder. The contextual ranker still rejects explicit model
      // mismatches and generic brand pages, so this is a narrow ambiguity
      // fallback rather than a relaxation of the normal relevance guard.
      const contextual = rankContextualSerpResults(
        query,
        [...new Map(contextualCandidates.map(candidate => [candidate.result.url, candidate])).values()]
          .map(candidate => ({ ...candidate.result, provider: candidate.provider, candidateIndex: candidate.index })),
        contextHint,
      );
      if (contextual.length > 0) {
        recordDataPathResult("search", true);
        const first = contextual[0]!;
        return finish(
          {
            query,
            provider: first.provider,
            results: contextual
              .map(({ provider: _provider, candidateIndex: _candidateIndex, ...result }) => result)
              .slice(0, maxResults),
          },
          false,
        );
      }
      if (honestlyEmpty.length > 0 && blocked.length === 0 && !ranOutOfTime) {
        recordDataPathResult("search", true);
        return finish({ query, provider: honestlyEmpty[honestlyEmpty.length - 1]!, results: [] }, false);
      }
      const detail = [
        blocked.length ? `blocked or unreachable: ${blocked.join(", ")}` : "",
        offTopic.length ? `off-topic results: ${offTopic.join(", ")}` : "",
        degraded.length ? `first-word-only results, likely throttling this exit: ${degraded.join(", ")}` : "",
        honestlyEmpty.length ? `no hits: ${honestlyEmpty.join(", ")}` : "",
        unavailable.length ? `not configured: ${unavailable.join(", ")}` : "",
        untried.length ? `out of time before: ${untried.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("; ");
      const message = ranOutOfTime
        ? `search exhausted its ${budget.totalMs}ms budget before the engines agreed (${detail})`
        : `no SERP provider could answer this query (${detail})`;
      // The health surface learns from real traffic, so a run of failures like
      // this shows up on /v1/health instead of only in the caller's timeout.
      recordDataPathResult("search", false, detail);
      throw new SearchFailure(message, measurement.snapshot());
      })();
      searchInFlight.set(flightKey, pending);
      try {
        return cloneSearchResult(await pending);
      } finally {
        if (searchInFlight.get(flightKey) === pending) searchInFlight.delete(flightKey);
      }
    },
  };
}

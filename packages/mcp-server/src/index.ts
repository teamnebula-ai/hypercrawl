import { buildLinkedInReader, type LinkedInReader } from "./linkedin-vm-read.js";
import { createHash } from "node:crypto";
import { runOnce, stable } from "./commit-once.js";
import { currentTenant as currentTenantId } from "./tenant-context.js";
import { sessionDriver } from "./session-driver.js";
import { isLinkedInUrl, LINKEDIN_PROFILE_REQUIRED, assertNoLinkedInStorageState, scrapeTimeoutMs, pageDeadlineAt, fetchFirst, fetchFirstEnabled, requiresIpRoyalProxy, crawlBudgetMs } from "@hypercrawl/core";
import { GuidedLoginStore } from "./guided-login.js";
import { installRequestDrain } from "./request-drain.js";
import { registerRunTools, type RunToolsDeps } from "./run-tools.js";
import { applyToolsets, captureToolRegistrations } from "./toolsets.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerSiteTools, type CrawlSnapshotLike } from "./site-tools.js";
import { saveBrowserLogin } from "./browser-login.js";
import { registerRegistryTools } from "./registry-tools.js";
import { registerTrackTools } from "./track-tools.js";
import { publicCrawlInput, readPublicMarkdown } from "./public-crawl.js";
import { publicGenerateInput, generatePublicTemplate, runTemplateGeneration } from "./public-generate.js";
import { z } from "zod";
import { egressRefusal, egressUrl } from "./egress-url.js";
import { registerSnapshotRead, type SnapshotFetcher } from "./snapshot-read.js";
import { snapshotFeatureEnabled } from "@hypercrawl/shared";
import {
  htmlToMarkdown,
  runExtractTool,
  rankExtractTools,
  isExtractResultUsable,
  extractPageData,
  withDrivablePage,
  acquireData,
  toApiTemplateMeta,
  replayApi as defaultReplayApi,
  makeSinglePassLearn,
  openRecordingSession,
  type BackendId,
  type DrivablePageOptions,
  type DrivablePage,
  type CrawlAction,
  type CapturedRequest,
  pathTemplateOf,
  resolvePathTemplate,
  type RungResult,
  type RemainingBudget,
  toAcquireRecord,
  type AcquireRecord,
  type AcquireOutcome,
  type ResponseCache,
  closeBrowserPools,
} from "@hypercrawl/core";
import { extractWithCache } from "./extract-cache.js";
// platformFetch/resolveProviderById/PROVIDERS back the hypercrawl_platform tool
// (the directly-addressed entry point); platformFetchDefault/platformFetchHtml back
// the URL-addressed acquire() ladder. They are NOT interchangeable: platformFetch
// gates on an EXPLICIT caller capability, platformFetchDefault picks capabilities[0].
import {
  platformFetch,
  platformFetchDefault,
  platformFetchHtml,
  resolveProviderById,
  resolveProviderByUrl,
  PROVIDERS,
} from "@hypercrawl/platforms";
import {
  buildBrowserCapture,
  buildBrowserCaptureAll,
  buildBrowserRenderHtml,
} from "./browser-capture.js";
import { buildReadRouting, staysOnRoutedRead, type ReadRouting } from "./read-route.js";
import {
  ALL_TOOL_TYPES,
  defaultAllowActions,
  createDriver,
  createPlaywrightDriverPage,
  createPuppeteerDriverPage,
  detectFormActionViaPage,
  executeApplication as executeApplicationReal,
  isToolType,
  type AgentRunConfig,
  type AgentResult,
  type CreatorProfile,
  type ExecuteApplicationConfig,
  type DryRunOutcome,
  type ExecuteApplicationResult,
  type ExecuteApplicationRuntime,
  type SubmissionPlan,
  type SubmittedOutcome,
  type PageDriver,
  type ToolType,
} from "@hypercrawl/browser";
import type { VisionLoopConfig, VisionLoopResult } from "@hypercrawl/agent";
import { loadLlmRungs, LLM_DISABLED } from "./llm-gate.js";
import type { Page as PlaywrightPage } from "playwright";
import type { Page as PuppeteerPage } from "puppeteer";
import { BrowserSessionStore } from "./browser-sessions.js";
import { cookieAccess } from "./cookie-access.js";
import { registerBrowserTools, type SessionResolver } from "./browser-tools.js";
import { registerScriptTools } from "./script-tools.js";
import { defaultScriptReceiptStore, pgTenantRunner } from "./script-receipts.js";
import { defaultScriptCatalog } from "./script-catalog.js";
import { pgActionHistory } from "./script-policy.js";
import { registerAnalyzeTools, type StoredTool } from "./analyze-tools.js";
import { TenantEventRings, TenantSessionNotices, processSessionNoticeStore, registerOpsTools } from "./ops-tools.js";
import { CapabilityMemory, SnapshotStore, AccountStore, type Registry } from "@hypercrawl/registry";
import { buildAccountCaptures } from "./account-capture.js";
import type { Template } from "@hypercrawl/shared";
import type { Cookie } from "@hypercrawl/bridge";
import { extractLinkedInConnectionsUrl, extractLinkedInPeople, isLinkedInPeopleSearchUrl, linkedInJobFields } from "@hypercrawl/bridge";
import { runDataAcquire, defaultAcquireMaxUsd, capabilityStoreFor, createPageMemo } from "./acquire-tool.js";
import { normalizeExtract, normalizeAgent, normalizeVision, normalizeSomRung } from "./rung-runners.js";
import { withBrowserContext } from "./browser-gate.js";
import { ledgerSpend, type SpendSink } from "./spend-ledger.js";
import { isQuotaExceeded, quotaToolResult } from "./quota.js";
import { extensionRing } from "./extension-metrics.js";
import { compactToolList } from "./tool-list-compact.js";

export interface FetchOpts {
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  actions?: CrawlAction[];
  /**
   * Which browser runtime the capture runs on: "playwright" (default) or "puppeteer"
   * (puppeteer-extra-plugin-stealth escalation). Threaded straight into core's
   * FetchOptions.backend; omitted => unchanged default behavior (playwright).
   */
  backend?: BackendId;
  /** Run a real (non-headless) window. Default true (headless). */
  headless?: boolean;
  /**
   * Navigation budget for this capture, in ms (core's FetchOptions.timeoutMs;
   * default 30000 there). Threaded so a caller that is itself on a clock -- the
   * search ladder, which has up to four engines to get through -- can shorten a
   * single page load instead of racing it and leaving the browser running.
   */
  timeoutMs?: number;
  /**
   * Wall-clock deadline (epoch ms) for the whole escalation ladder behind this fetch.
   * Omitted => now + HYPERCRAWL_CRAWL_BUDGET_MS (default 55s). `null` means this
   * crawl set no page clock, so each rung keeps its own timeout. A caller
   * `budgetMs` sets one deadline for the page, including the EMPTY-shell retry.
   */
  deadlineAt?: number | null;
  /** Receive the JSON/XHR traffic a browser render captured (core FetchOptions.onApiResponses). */
  onApiResponses?: (captured: import("@hypercrawl/core").CapturedResponse[]) => void;
}

/** Host (sans leading www.) for the registry api-template lookup. Mirrors the
 *  splitUrl() normalization inside core's acquireData so the pre-resolved lookup
 *  keys match the sync hook's (d, p). Empty string when unparseable. */
function hostOfApi(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Pathname for the registry api-template lookup (matches acquireData). */
function pathOfApi(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

export interface ServerDeps {
  /** P7.3 action scripts (hypercrawl_act action=script): authored-script catalog; default Postgres when a database is configured, else process memory. */
  scriptCatalog?: import("@hypercrawl/scripts").ScriptCatalog;
  /** Runtime idempotency records for action scripts; default Postgres when a database is configured, else process memory. */
  scriptIdempotencyStore?: import("@hypercrawl/scripts").IdempotencyStore;
  /**
   * Tool surface selection, same syntax as HYPERCRAWL_TOOLSETS (comma list of
   * toolsets or tool names; `all` = every tool). Omitted -> the env var, then `core`.
   */
  toolsets?: string;
  /** Read-only page access in the tenant's original Chrome profile. */
  collectorRead?: LinkedInReader;
  /** Process-built stores, scoped to each verified MCP caller. */
  runTools?: RunToolsDeps;
  fetchHtml: (url: string, opts?: FetchOpts) => Promise<string>;
  /**
   * HYPERCRAWL_SNAPSHOT=1 (experimental): renders a page and returns its HTML and aria
   * snapshot for hypercrawl_read format=snapshot. buildServerDeps wires the markdown read's
   * escalation ladder; default: one core fetchRenderedSnapshot render.
   */
  fetchSnapshot?: SnapshotFetcher;
  /** HYPERCRAWL_SNAPSHOT: an aria snapshot of HTML fetched without a browser (fetch first). */
  snapshotFromHtml?: (url: string, html: string, opts?: { styles?: boolean }) => Promise<{ aria: string; title: string }>;
  /**
   * The server's per-host throttle. `fetchHtml` and `fetchPage` already wait on it for
   * every request they send, so callers must not wait on it again.
   */
  crawlThrottle?: { wait: (url: string) => Promise<void> };
  /**
   * One plain, egress-checked, throttled GET of a page. hypercrawl_crawl tries it before the
   * browser (fetch first). Absent when the fetch pipeline is injected, a proxy is configured,
   * or HYPERCRAWL_FETCH_FIRST is off: the crawl then always renders.
   */
  fetchPlain?: (url: string, opts?: { deadlineAt?: number | null }) => Promise<import("@hypercrawl/core").FetchedDoc>;
  /**
   * Process-owned browser sessions. HTTP transport injects one shared store so
   * its request-scoped MCP servers can drive the same live pages.
   */
  browserSessions?: BrowserSessionStore;
  /**
   * Acquisition records for hypercrawl_metrics/_events/_speed. Omitted, createServer
   * uses one process-wide store, so records survive the per-request HTTP server.
   */
  eventRings?: TenantEventRings;
  /** Verified Collector saves. Omitted, createServer uses one process-wide store. */
  sessionNotices?: TenantSessionNotices;
  /** Mark the tenant's stored login for (domain, account) as expired. */
  authMarkFailed?: (domain: string, account: string) => Promise<number>;
  /** Live sign-in check for POST /v1/sessions when no site profile is configured. */
  verifySession?: (input: { domain: string; cookies: Cookie[] }) => Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Load a caller-scoped session before browser_open navigates to its URL. */
  resolveStorageState?: (url: string) => Promise<import("@hypercrawl/core").StorageState | undefined>;
  /** Stored host lookup for explicit browser authDomain requests. */
  authLoad?: SessionResolver;
  /**
   * Path-B capture seams: HyperCrawl's own hardened browser through a
   * residential proxy. Built by the dep builders and previously kept local to
   * them, which meant only the acquire ladder could reach a walled platform.
   * The REST façade needs the same seams to serve a platform route, so they
   * are exposed here rather than each surface standing up its own browser.
   * Optional: absent when no proxy is configured, and a provider that needs
   * one then returns null rather than firing a request the platform blocks.
   */
  browserCapture?: (navigateUrl: string, matchUrlSubstring: string) => Promise<unknown | null>;
  browserCaptureAll?: (navigateUrl: string, matchUrlSubstring: string, maxPages?: number) => Promise<unknown[]>;
  browserRenderHtml?: (navigateUrl: string) => Promise<string | null>;
  /** Direct/protected read routing for platform reads. See read-route.ts. */
  readRouting?: ReadRouting;
  /**
   * Like {@link ServerDeps.fetchHtml}, but preserves the escalation verdict alongside the
   * body: whether the final result still looks blocked, and which tier produced it.
   *
   * Tools that can act on a block need this — search retries a blocked SERP on the next
   * proxy exit, which is impossible once the flag is flattened away. Optional so existing
   * dep bundles (and tests that stub only fetchHtml) keep working; callers fall back to
   * fetchHtml and treat the result as unblocked.
   */
  fetchPage?: (
    url: string,
    opts?: FetchOpts,
  ) => Promise<{ html: string; blocked: boolean; via?: string; status?: number }>;
  registry: Registry;
  /**
   * Tenant the server operates on. P1: resolved PER REQUEST — buildServerDeps
   * exposes this as a live getter that returns the current request's tenant (set
   * by the REST façade after it resolves the API key, via runWithTenant) and
   * falls back to the process default (HYPERCRAWL_TENANT_ID || 'local') outside a
   * request. Read it at request time; do not snapshot it into a spread (see
   * createServer's Object.create for the acquire runner).
   */
  tenantId: string;
  version: string;
  /** `onUsdCost` receives each paid model completion's cost (the daily spend ledger). */
  generate?: (input: { url: string; html: string; fields?: string[]; onUsdCost?: (usd: number) => void }) => Promise<Template>;
  getCookies?: (domain: string) => Promise<Cookie[]>;
  /**
   * Capture / inspect stored authenticated sessions. INJECTED rather than
   * imported: the implementations live in `@hypercrawl/cli`'s session module,
   * and the CLI already depends on this package — importing them here would
   * close a dependency cycle. The CLI wires both at its createServer call,
   * exactly as it wires getCookies. Unwired, the tools say so.
   */
  authSave?: (domain: string) => Promise<{ domain: string; cookieCount: number }>;
  authList?: () => Promise<Array<{ domain: string; account?: string; cookieCount: number; savedAt: string; failedAt?: string }>>;
  /** Store cookies the Collector extension pushed over REST (already validated). */
  authImport?: (
    domain: string,
    cookies: Cookie[],
  ) => Promise<{ domain: string; cookieCount: number; droppedOversized: string[] }>;
  /** Delete the tenant's session for exactly this domain; rows deleted. */
  authDelete?: (domain: string) => Promise<number>;
  /** Mark the tenant's login for exactly (domain, account) as living in a server browser profile. */
  authMarkProfile?: (domain: string, account: string) => Promise<number>;
  /**
   * Enroll a logged-in session into the per-platform AccountPool (`platform_accounts`),
   * the write path the native providers (IG/X/FB) select from.
   * Injected like the auth pair (the capture lives in @hypercrawl/cli). Unwired -> the
   * account tools say so.
   */
  /**
   * Guided login: a visible browser on this host plus a /live/<token> view, so a
   * person logs in and the session lands in the account pool. Process-level,
   * like browserSessions, because the live route and the tools share it.
   */
  guidedLogin?: GuidedLoginStore;
  /** Opt-in: enroll a saved login as a pool account, using the site's configured residential exit. */
  enrollPoolAccount?: (input: { domain: string; account: string; cookies: unknown[] }) => Promise<{ platform: string; label: string }>;
  accountSave?: (input: {
    platform: string;
    label: string;
    proxyUrl?: string;
    domain?: string;
  }) => Promise<{ platform: string; label: string; cookieCount: number }>;
  /** Remove the tenant's pooled account for exactly this platform + label; rows removed. */
  accountRemove?: (input: { platform: string; label: string }) => Promise<number>;
  accountList?: () => Promise<
    Array<{
      platform: string;
      label: string;
      health: string;
      banCount: number;
      proxyUrl?: string;
      lastOkAt?: number;
      cooldownUntil?: number;
    }>
  >;
  /** Live-verify a pooled account (probe capture) and write its health back. */
  accountVerify?: (input: {
    platform: string;
    label: string;
  }) => Promise<{ platform: string; label: string; found: boolean; ok: boolean }>;
  /**
   * Capability report backing hypercrawl_setup. Injected for the same reason as
   * the auth pair: the report is built in @hypercrawl/cli, which depends on this
   * package.
   */
  doctor?: () => Promise<string[]>;
  /**
   * Run the autonomous browse-AND-act agent. Injectable for tests (a fake avoids
   * any network/browser); when omitted, a real model + Playwright driver + guard
   * are constructed and a chromium page is launched + torn down per call.
   */
  runAgent?: (config: AgentRunConfig) => Promise<AgentResult>;
  /**
   * Run the Computer-Use (vision) loop — the `driver: "vision"` path of the agent
   * tool (Batch 3). Injectable for tests (a fake transport + injected page avoids any
   * network/browser); when omitted, `runVisionLoop` opens its own headful page and
   * calls Anthropic with the computer-use beta. Kept a SEPARATE seam from `runAgent`
   * because the two loops have different config/result shapes (the vision loop owns its
   * own page lifecycle + step/cost guards; there is no shared driver/model/guard triple
   * to inject).
   */
  runVisionLoop?: (config: VisionLoopConfig) => Promise<VisionLoopResult>;
  /**
   * OVERRIDE for the set-of-marks rung (tier 4) of hypercrawl_acquire: return a
   * normalized RungResult, or null to fall through to pure vision (rung 5).
   * Injectable for tests (a fake avoids any browser/network). When omitted, the
   * DEFAULT production SoM driver runs — `runSomRungReal` (packages/agent) opens a
   * page, draws the numbered marks, and asks `claude-opus-4-8` (regular vision +
   * tools) to click a mark or finish with the data; a missing key / browser error
   * resolves to a clean fall-through so the ladder climbs to vision. Kept a
   * separate seam from `runAgent`/`runVisionLoop` because the SoM rung has its own
   * page-adapter + model contract (mark-and-act, not a tool allowlist or raw
   * computer-use coordinates).
   */
  runSom?: (url: string, remaining?: RemainingBudget) => Promise<RungResult | null>;
  /**
   * Sink for the per-acquire observability record (T6): cost-per-extraction +
   * success-rate axes for hypercrawl_acquire. When omitted, the handler logs a
   * structured line to STDERR (safe for an MCP stdio server — stdout is the
   * protocol channel). A deployment wires this to its real metrics sink.
   */
  emitAcquireMetric?: (record: AcquireRecord) => void;
  /**
   * USD the current tenant may still spend today (per-tenant daily quota), or
   * undefined when uncapped. Throws a QuotaExceededError when nothing is left.
   * The acquire runner clamps each acquire's maxUsd to it.
   */
  spendBudget?: () => Promise<number | undefined>;
  /**
   * The daily spend ledger: every model-spend path (spend-ledger.ts
   * MODEL_SPEND_PATHS) reports its USD here. The serving process points it at
   * the tenant's daily spend (quota.ts spendSinkFor). Unset = not accounted.
   */
  recordSpend?: SpendSink;
  /**
   * Run the Batch 4 "execute application" orchestrator — the `hypercrawl_apply` tool's
   * worker. Injectable for tests (a fake avoids any browser/network, and crucially lets the
   * gate suite assert no real submit fires); when omitted, a real path opens a page on the
   * selected backend, wraps it in the backend-neutral driver, and runs `executeApplication`
   * (which itself ALWAYS closes the page). Kept a SEPARATE seam from `runAgent`/`runVisionLoop`
   * because the orchestrator owns its own page lifecycle + the dry-run/confirm GATE and has a
   * distinct config/result shape (a `CreatorProfile` in, a dry-run preview OR submission result
   * out). The hard safety invariant lives in the orchestrator, NOT here: this seam never flips
   * dry-run → live; it merely forwards the caller's explicit `confirm`.
   */
  executeApplication?: (config: ExecuteApplicationConfig) => Promise<ExecuteApplicationResult>;
  /**
   * Replay a stored API request for the hypercrawl_data waterfall fast path.
   * Injectable for tests (a fake avoids any network); defaults to core's replayApi.
   */
  replayApi?: typeof defaultReplayApi;
  /**
   * Learn a page's data API by opening a recording browser pass. Injectable for
   * tests (a fake avoids any browser); when omitted, a real recording session
   * (withDrivablePage + recordApiTraffic) is opened. Only invoked by hypercrawl_data
   * when called with learn=true.
   */
  learnApi?: (url: string, needle: string) => Promise<CapturedRequest | null>;
  /**
   * TTL cache for successful API-replay payloads in the data waterfall.
   * Built from HYPERCRAWL_CACHE_TTL_MS (0 disables).
   */
  responseCache?: ResponseCache;
  /**
   * TTL cache for hypercrawl_extract / ladder extract results. Built from
   * HYPERCRAWL_EXTRACT_CACHE_TTL_MS, falling back to HYPERCRAWL_CACHE_TTL_MS.
   * A warm hit skips fetchHtml entirely (Ghost-style sub-ms path).
   */
  extractCache?: ResponseCache;
}

/**
 * Default production one-pass learn: a {fetchHtml, learnApi} pair backed by a
 * SINGLE recording browser session. fetchHtml renders the page and caches the
 * captured data API; learnApi distills it from that cache — so learn=true reuses
 * the one HTML pass instead of double-launching a second browser. A fresh pair is
 * built per request so its capture cache never leaks across calls. Mirrors
 * defaultRunAgent — browser-touching glue constructed only when not injected.
 *
 * The recording session opens on the requested backend (Batch 2 backendizes the
 * learn tier the same way Batch 1 backendized capture): `openRecordingSession`
 * resolves "playwright" (default) or "puppeteer" from the threaded opts, so a
 * `backend: "puppeteer"` data job records its data API on the stealth backend.
 * Omitted backend/headless => unchanged default (playwright, headless).
 */
function defaultSinglePassLearn(
  opts: Pick<DrivablePageOptions, "backend" | "headless"> = {},
): ReturnType<typeof makeSinglePassLearn> {
  return makeSinglePassLearn(() =>
    openRecordingSession({
      ...(opts.backend !== undefined ? { backend: opts.backend } : {}),
      ...(opts.headless !== undefined ? { headless: opts.headless } : {}),
    }),
  );
}

export { buildServerDeps, type BuildServerDepsOptions } from "./deps.js";
export {
  buildBrowserCapture,
  buildBrowserCaptureAll,
  buildBrowserRenderHtml,
  siteNativeProxy,
  withSession,
  type BrowserCapture,
  type BrowserCaptureAll,
  type BrowserRenderHtml,
} from "./browser-capture.js";
export { probeAccount } from "./account-probe.js";
export { verifyStoredLogin, type LoginCheckPage, type SessionVerifyResult } from "./session-verify.js";
export { buildReadRouting, type ReadRouting } from "./read-route.js";
export { GuidedLoginStore, createGuidedLoginStore, handleLiveRequest, LOGIN_TARGETS } from "./guided-login.js";
export * from "./rung-runners.js";
export * from "./quota.js";
export * from "./browser-gate.js";
export * from "./spend-ledger.js";

/**
 * The apply result as returned to callers. A dry-run preview carried the same base64
 * PNG twice (top-level `screenshot` and `plan.screenshot`), doubling a payload that is
 * mostly image. The dry-run keeps the advertised top-level copy and drops the plan's;
 * a submitted result is untouched because its plan copy is the only filled-form image.
 */
export type ApplyResultPayload =
  | (Omit<DryRunOutcome, "plan"> & { plan: Omit<SubmissionPlan, "screenshot"> })
  | SubmittedOutcome;

export function compactApplyResult(result: ExecuteApplicationResult): ApplyResultPayload {
  if (result.mode !== "dry-run") return result;
  const { screenshot: _duplicate, ...plan } = result.plan;
  return { ...result, plan };
}

/**
 * Default production `executeApplication`: build an `ExecuteApplicationRuntime` that opens the
 * target form on the engine the CALLER selected (`config.backend`/`headless`/`storageState`),
 * wraps the live page in the backend-neutral `createDriver` (exactly the Batch 2/3 driver the
 * smoke test uses), and hands it to the real `executeApplication` — which runs the field-map +
 * the long-tail agent (when wired) + the GATE, and ALWAYS closes the page.
 *
 * The hard safety invariant is NOT this function's job: it threads the caller's `config`
 * (including `confirm`) straight through. The dry-run-by-default gate lives in the orchestrator
 * core (`runExecuteApplication`), which submits ONLY on `confirm === true`. Nothing here can
 * flip that.
 *
 * No long-tail agent runner is wired by default here (`buildAgentFill` omitted), so the
 * deterministic field-map drives the fill with no model call — the same minimal, predictable
 * path the smoke exercises. (A future revision can wire the DOM/vision agent for the long tail
 * by supplying `buildAgentFill`; the orchestrator already supports it.) The injected test seam
 * (`deps.executeApplication`) keeps the plain `(config) => result` signature — the runtime/
 * browser wiring only matters on this real path, which actually opens a browser.
 */
export async function defaultExecuteApplication(
  config: ExecuteApplicationConfig,
): Promise<ExecuteApplicationResult> {
  const backend = config.backend ?? "playwright";
  const runtime: ExecuteApplicationRuntime = {
    async open(
      cfg: ExecuteApplicationConfig,
    ): Promise<{
      driver: PageDriver;
      close: () => Promise<void>;
      detectFormAction?: () => Promise<string | undefined>;
    }> {
      // Open the page on the selected engine through the same core seam the agent path uses,
      // honoring the caller's authed session + headless choice. withDrivablePage returns a
      // Playwright Page on the default path and a Puppeteer page (through the same field) on
      // the puppeteer path — pick the matching driver-page adapter so the shared backend-neutral
      // driver drives either.
      const drivable = await withDrivablePage({
        ...(cfg.storageState !== undefined ? { storageState: cfg.storageState } : {}),
        ...(cfg.backend !== undefined ? { backend: cfg.backend } : {}),
        ...(cfg.headless !== undefined ? { headless: cfg.headless } : {}),
      });
      // Build the backend-neutral DriverPage ONCE (it exposes `evaluate`, which the action-only
      // PageDriver does not), so we can both drive the page AND supply a real form-action detector
      // for the submission plan. Navigate before returning (the orchestrator expects the driver
      // positioned on the page); use the raw page's goto so we don't depend on a navigate default.
      if (backend === "puppeteer") {
        const raw = drivable.page as unknown as PuppeteerPage;
        await raw.goto(cfg.url, { waitUntil: "domcontentloaded" });
        const driverPage = createPuppeteerDriverPage(raw);
        return {
          driver: sessionDriver(driverPage, { accountBound: cfg.storageState !== undefined }),
          close: () => drivable.close(),
          detectFormAction: () => detectFormActionViaPage(driverPage),
        };
      }
      const raw = drivable.page as unknown as PlaywrightPage;
      await raw.goto(cfg.url, { waitUntil: "domcontentloaded" });
      const driverPage = createPlaywrightDriverPage(raw);
      return {
        driver: sessionDriver(driverPage, { accountBound: cfg.storageState !== undefined }),
        close: () => drivable.close(),
        detectFormAction: () => detectFormActionViaPage(driverPage),
      };
    },
  };
  return executeApplicationReal(config, runtime);
}

/**
 * Daily spend quota for a model run: throws QuotaExceededError when the tenant's
 * day is spent, else returns `requested` clamped to what is left.
 */
async function clampToDailyBudget(deps: Pick<ServerDeps, "spendBudget">, requested: number): Promise<number> {
  const left = deps.spendBudget ? await deps.spendBudget() : undefined;
  return left === undefined ? requested : Math.min(requested, left);
}

/**
 * Run one application for the current tenant, shared by the `hypercrawl_apply` MCP tool
 * and the REST `POST /apply` route: the daily spend cap (refused when spent, maxUsd clamped
 * to what is left), one browser-context slot (kind "apply"), and the model spend written to
 * the daily ledger. `confirm` reaches the orchestrator VERBATIM via buildApplyConfig.
 * Throws QuotaExceededError when a quota refuses the run. `onStart` is called right before the
 * application itself runs (after the spend quota and the context slot admitted it), so a caller
 * can tell a refusal before anything was submitted from a failure during the run.
 */
export async function runApplyWithBudget(
  deps: Pick<ServerDeps, "tenantId" | "spendBudget" | "recordSpend" | "executeApplication">,
  input: ApplyInput,
  onStart?: () => void,
): Promise<ApplyResultPayload> {
  const tenantId = deps.tenantId;
  const maxUsd = await clampToDailyBudget(deps, input.maxUsd ?? 1.0);
  const capped = input.maxUsd !== undefined || maxUsd < 1.0;
  const applyConfig = buildApplyConfig({ ...input, ...(capped ? { maxUsd } : {}) });
  // Injected executeApplication (tests) takes only config; the real default path opens a
  // page on the selected backend, drives it, runs the gate, and always closes it.
  const result = await withBrowserContext("apply", tenantId, () => {
    onStart?.();
    return deps.executeApplication ? deps.executeApplication(applyConfig) : defaultExecuteApplication(applyConfig);
  });
  ledgerSpend(deps.recordSpend, "apply", tenantId, result.usdSpent);
  return compactApplyResult(result);
}

type ApplyDeps = Pick<ServerDeps, "tenantId" | "spendBudget" | "recordSpend" | "executeApplication">;

/** A confirmed application: submitted (or replayed), or refused by the run-once guard. */
export type ConfirmedApply =
  | { ok: true; payload: ApplyResultPayload }
  | { ok: false; reason: "key_reused" | "in_doubt"; key: string; detail?: string };

/**
 * Submit a confirmed application at most once per tenant and key, shared by the
 * `hypercrawl_apply` MCP tool and the REST `POST /apply` route (one guard, so an application
 * confirmed on one surface is not submitted again through the other). A confirmed submit has
 * no durable receipt: it runs once per key, a repeat replays the first payload, a repeat after a
 * failure is refused as in doubt (it may have gone through), and a key reused for a different
 * application is refused (commit-once.ts). Without an idempotencyKey the key is derived from
 * the application itself (url, profile, context, session), as action scripts derive theirs.
 * Errors from the run (a quota refusal included) are thrown to the caller on the first call.
 * A refusal before the application started (the spend quota, no browser-context slot) frees
 * the key, so a retry runs normally; a failure once it started keeps the key in doubt.
 */
export async function applyConfirmedOnce(
  deps: ApplyDeps,
  input: ApplyInput,
  opts: { tenantId: string; idempotencyKey?: string },
): Promise<ConfirmedApply> {
  const application = stable({ url: input.url, profile: input.profile, context: input.context, storageState: input.storageState });
  const key = opts.idempotencyKey ?? `derived:${createHash("sha256").update(application).digest("hex")}`;
  let started = false;
  return (await runOnce(`apply\u0000${opts.tenantId}\u0000${key}`, application,
    async (): Promise<ConfirmedApply> => ({
      ok: true,
      payload: await runApplyWithBudget(deps, { ...input, confirm: true }, () => { started = true; }),
    }), {
      keepOnFailure: true,
      freeOnError: () => !started,
      mismatch: (): ConfirmedApply => ({ ok: false, reason: "key_reused", key }),
      inDoubt: (detail): ConfirmedApply => ({ ok: false, reason: "in_doubt", key, detail }),
    })) as ConfirmedApply;
}

/** The answer of a refused confirmed apply, for both surfaces. */
function confirmedApplyRefusal(who: string, r: Extract<ConfirmedApply, { ok: false }>, keyGiven: boolean): string {
  if (r.reason === "key_reused") return `${who}: idempotencyKey "${r.key}" was already used for a different application; use a new key.`;
  return (
    `${who}: this application was already submitted with confirm:true and failed after it started (${r.detail ?? "error"}). ` +
    "It may or may not have gone through, so it is not submitted again. Check the target" +
    (keyGiven ? ", then use a new idempotencyKey if it did not go through." : ", then pass a new idempotencyKey if it did not go through.")
  );
}

/**
 * The REST `POST /apply` route after auth, quota admission and JSON parsing: validates the
 * body, applies the egress check, and runs the application. `confirm: true` goes through
 * {@link applyConfirmedOnce} (409 when the guard refuses); anything else is a dry-run preview,
 * never recorded. Throws what the run throws (QuotaExceededError included).
 */
export async function restApply(deps: ApplyDeps, body: unknown): Promise<{ status: number; json: unknown }> {
  const input = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Partial<ApplyInput> & { idempotencyKey?: unknown };
  if (!input.url || typeof input.url !== "string") return { status: 400, json: { error: "url is required" } };
  if (!input.profile || typeof input.profile !== "object") {
    return { status: 400, json: { error: "profile is required (CreatorProfile { fields, answers? })" } };
  }
  const key = input.idempotencyKey;
  if (key !== undefined && (typeof key !== "string" || key.length < 1 || key.length > 200)) {
    return { status: 400, json: { error: "idempotencyKey must be a string of 1 to 200 characters" } };
  }
  const refusal = await egressRefusal(input.url);
  if (refusal) return { status: 400, json: { error: refusal } };
  const { idempotencyKey: _key, ...rest } = input;
  const application = rest as ApplyInput;
  if (application.confirm !== true) return { status: 200, json: await runApplyWithBudget(deps, application) };
  const r = await applyConfirmedOnce(deps, application, { tenantId: deps.tenantId ?? "", ...(key !== undefined ? { idempotencyKey: key as string } : {}) });
  if (r.ok) return { status: 200, json: r.payload };
  return {
    status: 409,
    json: { error: confirmedApplyRefusal("POST /apply", r, key !== undefined), code: r.reason === "in_doubt" ? "IN_DOUBT" : "IDEMPOTENCY_KEY_REUSED" },
  };
}

/** Raw apply input shared by the `hypercrawl_apply` MCP tool and the REST `POST /apply` route. */
export interface ApplyInput {
  url: string;
  profile: CreatorProfile;
  context?: ExecuteApplicationConfig["context"];
  confirm?: ExecuteApplicationConfig["confirm"];
  backend?: ExecuteApplicationConfig["backend"];
  headless?: ExecuteApplicationConfig["headless"];
  driver?: ExecuteApplicationConfig["driver"];
  storageState?: unknown;
  maxSteps?: ExecuteApplicationConfig["maxSteps"];
  maxUsd?: ExecuteApplicationConfig["maxUsd"];
}

/**
 * Build the orchestrator config from raw apply input, threading `confirm` VERBATIM.
 * Shared by the `hypercrawl_apply` MCP tool and the REST `POST /apply` route so the
 * confirm-gate plumbing lives in EXACTLY ONE place: `confirm` is forwarded ONLY when the
 * caller supplied it (omitted => the orchestrator's dry-run default). No caller surface can
 * default it to true — the gate itself lives in the orchestrator core (`runExecuteApplication`),
 * which submits ONLY on `confirm === true`.
 */
export function buildApplyConfig(input: ApplyInput): ExecuteApplicationConfig {
  return {
    url: input.url,
    profile: input.profile,
    ...(input.context !== undefined ? { context: input.context } : {}),
    ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
    ...(input.backend !== undefined ? { backend: input.backend } : {}),
    ...(input.headless !== undefined ? { headless: input.headless } : {}),
    ...(input.driver !== undefined ? { driver: input.driver } : {}),
    ...(input.storageState !== undefined
      ? { storageState: input.storageState as ExecuteApplicationConfig["storageState"] }
      : {}),
    ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
    ...(input.maxUsd !== undefined ? { maxUsd: input.maxUsd } : {}),
  };
}

// zod mirror of core's CrawlAction, so MCP callers can drive SPA/search portals.
const actionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click"), selector: z.string(), timeoutMs: z.number().optional() }),
  z.object({ type: z.literal("fill"), selector: z.string(), value: z.string(), timeoutMs: z.number().optional() }),
  z.object({ type: z.literal("waitForSelector"), selector: z.string(), timeoutMs: z.number().optional() }),
  z.object({ type: z.literal("waitForTimeout"), ms: z.number() }),
]);

// Per-job browser-runtime selection, shared by the crawl/data/extract input schemas.
// Both are optional; omitting them resolves to the unchanged default (playwright,
// headless). `backend: "puppeteer"` opts a job into the puppeteer-extra-plugin-stealth
// escalation; `headless: false` opens a real (non-headless) window. The agent tool is
// intentionally NOT extended here (Batch 2).
const backendSchema = z.enum(["playwright", "puppeteer"]).optional();
const headlessSchema = z.boolean().optional();

/** Options for a single acquire() run (mirror the hypercrawl_acquire tool inputs). */
export interface AcquireRunnerOpts {
  needle?: string;
  maxUsd?: number;
  maxSlotSeconds?: number;
  backend?: "playwright" | "puppeteer";
  headless?: boolean;
  /** False renders without trying the plain fetch first (default: fetch first when wired). */
  fetchFirst?: boolean;
}

/**
 * Build the per-URL acquire() ladder runner from the server deps. This is the exact
 * wiring the hypercrawl_acquire tool uses (waterfall → learned extract → DOM agent →
 * SoM → vision → specialist, intent-aware, two-axis budget, capability memory, metric
 * emission), factored out so hypercrawl_crawl_site can run the same ladder per page.
 * Returns the AcquireOutcome (the tool wraps it in MCP content; the crawl aggregates it).
 */
export function buildAcquireRunner(deps: ServerDeps): (url: string, opts?: AcquireRunnerOpts) => Promise<AcquireOutcome> {
  // Path-B native capture (puppeteer-stealth + residential proxy); undefined
  // without a proxy, so native providers fall back rather than launching one.
  const anonCapture = buildBrowserCapture(process.env);
  const anonCaptureAll = buildBrowserCaptureAll(process.env);
  const anonRenderHtml = buildBrowserRenderHtml(process.env);
  const accountCaptures = process.env.DATABASE_URL
    ? buildAccountCaptures(
        { env: process.env, store: new AccountStore(), tenantId: () => deps.tenantId },
        { capture: anonCapture, captureAll: anonCaptureAll, renderHtml: anonRenderHtml },
      )
    : undefined;
  const browserCapture = accountCaptures?.browserCapture ?? anonCapture;
  const browserCaptureAll = accountCaptures?.browserCaptureAll ?? anonCaptureAll;
  const browserRenderHtml = deps.browserRenderHtml ?? accountCaptures?.browserRenderHtml ?? anonRenderHtml;
  return async (url, opts = {}) => {
    if (isLinkedInUrl(url)) {
      const read = deps.collectorRead ?? buildLinkedInReader(process.env, () => deps.tenantId);
      const { html, ...page } = await read(url);
      const matched = !opts.needle || page.text.toLowerCase().includes(opts.needle.toLowerCase());
      return { data: { ...page, ...linkedInJobFields(page.url, html) }, markdown: htmlToMarkdown(html), tier: 0, costUsd: 0, slotSeconds: 0,
        blocked: !matched, via: "markdown", attempts: [],
        ...(!matched ? { reason: "Requested content was not found in the current Chrome page; no browser fallback was attempted." } : {}) };
    }
    const { needle, maxSlotSeconds, backend, headless } = opts;
    // Fetch first (same eligibility as hypercrawl_crawl): the cheap rungs run on one plain GET
    // before any render. A page that drives or identifies the browser keeps the render path.
    let plainEligible =
      Boolean(deps.fetchPlain) && opts.fetchFirst !== false && fetchFirstEnabled(process.env) &&
      !backend && headless === undefined &&
      !resolveProviderByUrl(url) && !staysOnRoutedRead(url) && !requiresIpRoyalProxy(url);
    if (plainEligible && deps.resolveStorageState) {
      try { plainEligible = !(await deps.resolveStorageState(url)); } catch { plainEligible = false; }
    }
    // Pages the plain fetch served, so a later pageHtml() of one reads it instead of rendering.
    const plainPages = new Map<string, string>();
    // One plain GET per URL per acquisition, shared by fetch first and the read recipe.
    // The shared promise keeps the original rejection, so fetch first sees the real error.
    const plainDocs = new Map<string, Promise<import("@hypercrawl/core").FetchedDoc>>();
    const plainDoc = (uu: string) => {
      let d = plainDocs.get(uu);
      if (!d) {
        plainDocs.set(uu, (d = deps.fetchPlain!(uu, { deadlineAt: Date.now() + crawlBudgetMs(process.env) })));
        d.catch(() => undefined); // observed here; each consumer handles the rejection itself
      }
      return d;
    };
    // Daily spend quota: refuse when exhausted, else never let one acquire exceed what is left.
    const leftToday = deps.spendBudget ? await deps.spendBudget() : undefined;
    const maxUsd = leftToday === undefined ? opts.maxUsd : Math.min(opts.maxUsd ?? defaultAcquireMaxUsd(), leftToday);
    const visionEnv = { ...process.env };
    // The LLM rungs load only when HYPERCRAWL_LLM=1. Off, each is a stub with today's
    // no-key outcome (agent/vision throw, SoM skips) that holds no browser slot.
    const llm = () => loadLlmRungs(visionEnv);
    const captureOpts: FetchOpts = {
      ...(backend ? { backend } : {}),
      ...(headless !== undefined ? { headless } : {}),
    };
    const preApi = await deps.registry.findApiTemplate(deps.tenantId, hostOfApi(url), pathOfApi(url));
    // Capability memory keyed by host + path template (Postgres, else process-local). The
    // templates already known for the host are sibling evidence for a single-word slug.
    const capStore = capabilityStoreFor(process.env, () => new CapabilityMemory());
    let knownTemplates: string[] = [];
    try { knownTemplates = (await capStore.pageTypes?.(deps.tenantId, hostOfApi(url))) ?? []; } catch { knownTemplates = []; }
    const acquireMemory = {
      store: capStore,
      tenantId: deps.tenantId,
      domain: hostOfApi(url),
      pageType: resolvePathTemplate(url, knownTemplates),
    };
    // One render per URL for every rung, recording its API traffic (single-pass learning).
    const pages = createPageMemo((u, onApiResponses) => deps.fetchHtml(u, { ...captureOpts, onApiResponses }));
    const host = hostOfApi(url);
    const dataGoal =
      "Find and return the structured data on this page" +
      (needle ? ` matching "${needle}"` : "") +
      ". Call finish with the data as JSON.";
    const runExtract = async (u: string): Promise<RungResult | null> => {
      const templates = await deps.registry.findByDomain(deps.tenantId, host);
      // Templates whose url_pattern matches this path (exact, then path template)
      // first, then the domain's other extract tools as a fallback. A tool whose
      // fields mostly fail to resolve is the wrong tool (or a page redesigned past
      // healing) and does not answer; with none usable the rung is skipped.
      const tools = rankExtractTools(templates, u);
      if (tools.length === 0) return null; // no learned extract tool for this domain -> skip
      let page: Promise<string> | undefined;
      for (const tool of tools) {
        const { result } = await extractWithCache({
          ...(deps.extractCache ? { cache: deps.extractCache } : {}),
          tenantId: deps.tenantId,
          domain: host,
          tool: tool.name,
          url: u,
          fetchHtml: () => (page ??= pages.render(u)),
          run: (html) => runExtractTool(tool, html),
        });
        if (isExtractResultUsable(result)) return normalizeExtract(result);
      }
      return null;
    };
    const runAgentRung = async (u: string, remaining?: RemainingBudget): Promise<RungResult> => {
      const cfg: AgentRunConfig = {
        goal: dataGoal,
        startUrl: u,
        guard: {
          allowDomains: [host],
          // Data intent: read-only (no type/click/key/solve_captcha).
          allowActions: defaultAllowActions("data"),
          maxSteps: 20,
          // Cap on the budget LEFT after cheaper rungs (acquire threads it), not the
          // full per-acquire total — else agent + vision each spend up to maxUsd and
          // overshoot it. Falls back to the standalone default when no budget was set.
          maxUsd: remaining?.maxUsd ?? maxUsd ?? defaultAcquireMaxUsd(),
          // Same for wall time: the slot-seconds left bound the run while it runs,
          // not only the climb after it returns.
          timeoutMs:
            remaining?.maxSlotSeconds !== undefined
              ? Math.min(300000, remaining.maxSlotSeconds * 1000)
              : 300000,
        },
      };
      const started = Date.now();
      const mod = deps.runAgent ? undefined : await llm();
      if (!deps.runAgent && !mod) throw new Error(LLM_DISABLED);
      const r = await withBrowserContext("agent", deps.tenantId, () => deps.runAgent
        ? deps.runAgent(cfg)
        : mod!.defaultRunAgent(cfg, {
            ...(backend !== undefined ? { backend } : {}),
            ...(headless !== undefined ? { headless } : {}),
          }));
      return normalizeAgent(r, { slotSeconds: (Date.now() - started) / 1000 });
    };
    const runVisionRung = async (u: string, remaining?: RemainingBudget): Promise<RungResult> => {
      // An injected runner is an explicit seam: the module only supplies its transport.
      const mod = deps.runVisionLoop ? await llm()?.catch(() => undefined) : await llm();
      if (!deps.runVisionLoop && !mod) throw new Error(LLM_DISABLED);
      const cfg: VisionLoopConfig = {
        goal: dataGoal,
        url: u,
        maxSteps: 25,
        // Cap on the budget LEFT after cheaper rungs (see runAgentRung).
        maxUsd: remaining?.maxUsd ?? maxUsd ?? defaultAcquireMaxUsd(),
        ...(backend !== undefined ? { backend } : {}),
        ...(headless !== undefined ? { headless } : {}),
        apiKey: visionEnv.ANTHROPIC_API_KEY,
        ...(mod ? mod.visionTransportFromEnv(mod.resolveVisionProvider(visionEnv), visionEnv) : {}),
      };
      const started = Date.now();
      const r = await withBrowserContext("agent", deps.tenantId, () => deps.runVisionLoop ? deps.runVisionLoop(cfg) : mod!.runVisionRungDefault(cfg));
      return normalizeVision(r, { costUsd: r.usdSpent, slotSeconds: (Date.now() - started) / 1000 });
    };
    const runSomRungRunner = async (u: string, remaining?: RemainingBudget): Promise<RungResult | null> => {
      if (deps.runSom) return deps.runSom(u, remaining);
      const mod = await llm();
      if (!mod) return null;
      const started = Date.now();
      const r = await withBrowserContext("agent", deps.tenantId, () => mod.runSomRungDefault({
        url: u,
        goal: dataGoal,
        // Cap on the budget LEFT after cheaper rungs (see runAgentRung).
        maxUsd: remaining?.maxUsd ?? maxUsd ?? defaultAcquireMaxUsd(),
        ...(backend !== undefined ? { backend } : {}),
        ...(headless !== undefined ? { headless } : {}),
        ...(visionEnv.ANTHROPIC_API_KEY ? { apiKey: visionEnv.ANTHROPIC_API_KEY } : {}),
        ...mod.somTransportFromEnv(mod.resolveVisionProvider(visionEnv), visionEnv),
      }));
      return normalizeSomRung(r, { costUsd: r.usdSpent ?? 0, slotSeconds: (Date.now() - started) / 1000 });
    };
    const outcome = await runDataAcquire(
      url,
      { ...(needle !== undefined ? { needle } : {}) },
      {
        runWaterfall: (u, n, learned) =>
          acquireData(u, n, {
            replay: deps.replayApi ?? defaultReplayApi,
            fetchHtml: (uu) => pages.render(uu),
            ...(plainEligible
              ? {
                  fetchPlain: async (uu: string) => {
                    const { classifyCrawlBody } = await import("./site-tools.js");
                    const ff = await fetchFirst(
                      uu,
                      { fetch: (x) => plainDoc(x) },
                      { reject: (h, status) => classifyCrawlBody(h, { rendered: false, url: uu, status })?.code ?? null },
                    );
                    if (ff.via !== "fetch") return null;
                    plainPages.set(uu, ff.html);
                    return ff.html;
                  },
                }
              : {}),
            findApiTemplate: (d, p) => {
              if (learned?.api) return { request: learned.api };
              if (learned?.noReplay || !preApi) return null;
              if (preApi.meta.domain !== d) return null;
              if (p !== undefined && preApi.template.url_pattern !== p) return null;
              return { request: preApi.meta.request };
            },
            storeApiTemplate: (d, p, req) => {
              void deps.registry
                .upsertApiTemplate(deps.tenantId, toApiTemplateMeta(d, p, req, () => new Date()))
                .catch((err) => console.error("hypercrawl_acquire: upsertApiTemplate failed (non-fatal)", err));
            },
            ...(deps.responseCache ? { responseCache: deps.responseCache, cacheScope: deps.tenantId } : {}),
          }).then((r) => ({ ...r, ...(pages.captured(u) ? { captured: pages.captured(u) } : {}) })),
        pageHtml: (u) => (plainPages.has(u) ? Promise.resolve(plainPages.get(u)!) : pages.pageHtml(u)),
        // Read scripts run only where fetch first may. The recipe's GET gets the page-class
        // veto fetch first applies (challenge, WAF denial, soft-404, empty, sign-in wall),
        // except an app shell: a shell that embeds its records is what a recipe answers.
        ...(plainEligible
          ? {
              fetchPlainHtml: async (uu: string) => {
                const d = await plainDoc(uu).catch(() => null);
                if (!d || d.status < 200 || d.status >= 300) return null;
                if (d.contentType && !/^(text\/html|application\/xhtml\+xml)\b/i.test(d.contentType.trim())) return null;
                const { classifyCrawlBody } = await import("./site-tools.js");
                const env = classifyCrawlBody(d.html, { rendered: false, url: uu, status: d.status });
                if (env && env.pageClass !== "app-shell") return null;
                return d.html;
              },
            }
          : {}),
        ...(deps.generate
          ? {
              generateExtractor: async (u: string, html: string, fields?: string[]) => {
                const tenantId = deps.tenantId;
                return (await deps.generate!({
                  url: u, html, ...(fields ? { fields } : {}),
                  onUsdCost: (usd) => ledgerSpend(deps.recordSpend, "toolgen", tenantId, usd),
                })).tools;
              },
            }
          : {}),
        onApiLearned: (u, req) => {
          void deps.registry
            .upsertApiTemplate(deps.tenantId, toApiTemplateMeta(hostOfApi(u), pathOfApi(u), req, () => new Date()))
            .catch((err) => console.error("hypercrawl_acquire: upsertApiTemplate failed (non-fatal)", err));
        },
        runSpecialist: (u) =>
          platformFetchDefault(u, {
            ...(browserCapture ? { browserCapture } : {}),
            ...(browserCaptureAll ? { browserCaptureAll } : {}),
            ...(browserRenderHtml ? { browserRenderHtml } : {}),
            ...deps.readRouting,
          }),
        runExtract,
        runAgent: runAgentRung,
        runSom: runSomRungRunner,
        runVision: runVisionRung,
        specialistCostUsd: 0.01,
        // Only a WALLED domain short-circuits the ladder to rung 6. Merely having
        // a provider is not enough: reddit/beehiiv are publicly fetchable, so
        // skipping rungs 0-5 for them turns any 404/429/non-listing path into a
        // hard failure instead of a cheaper waterfall success.
        hasSpecialist: resolveProviderByUrl(url)?.shortCircuits === true,
        ...(maxUsd !== undefined ? { maxUsd } : {}),
        ...(maxSlotSeconds !== undefined ? { maxSlotSeconds } : {}),
        memory: acquireMemory,
      },
    );
    const emitMetric =
      deps.emitAcquireMetric ??
      ((r: AcquireRecord) => console.error(`[hypercrawl:metric] ${JSON.stringify(r)}`));
    emitMetric(toAcquireRecord(url, outcome));
    // The ladder's paid rungs (agent, SoM, vision, specialist) are summed in costUsd.
    ledgerSpend(deps.recordSpend, "acquire", deps.tenantId, outcome.costUsd);
    return outcome;
  };
}

/**
 * Guard for hypercrawl_platform's two-key addressing. The tool validates
 * `capability` against `resolveProviderById(platform)`, but platformFetch()
 * resolves on `url` FIRST and ignores `platform` — so a mismatched pair
 * validates one provider and then executes another
 * (e.g. {platform:"reddit", url:"https://x.beehiiv.com/p/a"}).
 *
 * Returns a message naming BOTH sides when they disagree, or null when the
 * request is unambiguous (no url given, or the url's provider IS `platform`).
 */
export function platformUrlMismatch(platform: string, url?: string): string | null {
  if (!url) return null;
  const byUrl = resolveProviderByUrl(url);
  if (byUrl && byUrl.id === platform) return null;
  const urlSide = byUrl
    ? `provider "${byUrl.id}"`
    : "NO provider (its host is not handled by any provider)";
  return (
    `hypercrawl_platform: conflicting request — url "${url}" resolves to ${urlSide}, ` +
    `but platform "${platform}" was requested. The url decides which provider runs, so this ` +
    `would execute a provider other than the one validated. ` +
    (byUrl
      ? `Call it with platform:"${byUrl.id}", or drop the url to address "${platform}" directly.`
      : `Drop the url to address "${platform}" directly, or pass a url on "${platform}"'s domain.`)
  );
}

/**
 * Open a live page and wrap it in the backend-neutral driver.
 *
 * The `DrivablePage.page` field is the ENGINE surface, not a `DriverPage` — it has
 * no `resolve`/`evaluate`/`mouseClick`. So it must go through the matching
 * `create*DriverPage` adapter before `createDriver`, exactly as the agent and
 * execute-application paths above do. Handing `drivable.page` straight to
 * `createDriver` typechecks only behind a cast and then fails on the first
 * primitive at runtime.
 */
async function openBrowserSession(
  opts: DrivablePageOptions,
): Promise<{ drivable: DrivablePage; driver: PageDriver }> {
  const drivable = await withDrivablePage(opts);
  // A saved session makes the page account-bound: auto pacing treats it as an account.
  const accountBound = opts.storageState !== undefined;
  if (opts.backend === "puppeteer") {
    const raw = drivable.page as unknown as PuppeteerPage;
    return { drivable, driver: sessionDriver(createPuppeteerDriverPage(raw), { accountBound }) };
  }
  const raw = drivable.page as unknown as PlaywrightPage;
  return { drivable, driver: sessionDriver(createPlaywrightDriverPage(raw), { accountBound }) };
}

/**
 * Every open session pins a Chromium context, so they must be released when the
 * process winds down.
 *
 * Tracked in ONE module-level set behind ONE beforeExit listener rather than a
 * listener per server: a process hosts one server in production, but the test
 * suite builds many, and a per-server listener trips Node's max-listeners
 * warning at eleven — an unbounded accumulation on a process-global emitter.
 */
const shutdownStores = new Set<BrowserSessionStore>();
const sweepTimers = new WeakMap<BrowserSessionStore, ReturnType<typeof setInterval>>();
let shutdownHookInstalled = false;

function registerForShutdown(store: BrowserSessionStore): void {
  shutdownStores.add(store);
  if (shutdownHookInstalled) return;
  shutdownHookInstalled = true;
  process.once("beforeExit", () => {
    for (const s of shutdownStores) void disposeBrowserSessionStore(s).catch(() => {
      console.error("HyperCrawl browser shutdown failed");
    });
    void closeBrowserPools();
  });
}

/**
 * Build one process-owned browser session store, including idle sweeping and
 * shutdown cleanup. HTTP callers create this once and inject it into each
 * request-scoped MCP server; stdio callers let createServer build its store.
 */
export function createBrowserSessionStore(
  env: NodeJS.ProcessEnv = process.env,
): BrowserSessionStore {
  const store = new BrowserSessionStore({
    open: openBrowserSession,
    maxSessions: Number(env.HYPERCRAWL_MAX_SESSIONS ?? 4),
  });
  const sweepTimer = setInterval(() => {
    void store.sweep().catch(() => console.error("HyperCrawl browser sweep failed"));
  }, 60_000);
  sweepTimer.unref();
  sweepTimers.set(store, sweepTimer);
  registerForShutdown(store);
  return store;
}

/** Fence opens, clear the process sweep timer, and drain owned pages. */
export async function disposeBrowserSessionStore(store: BrowserSessionStore): Promise<void> {
  const timer = sweepTimers.get(store);
  if (timer) clearInterval(timer);
  sweepTimers.delete(store);
  await store.dispose();
  shutdownStores.delete(store);
}

/**
 * The store createServer uses when the caller injects none, built on first use
 * and then shared. The HTTP transport builds a server per request, so a store
 * per createServer call added a sweep timer on every request, kept every store
 * alive in `shutdownStores`, and dropped each session when its request ended.
 */
let processBrowserSessions: BrowserSessionStore | undefined;

function processBrowserSessionStore(): BrowserSessionStore {
  processBrowserSessions ??= createBrowserSessionStore(process.env);
  return processBrowserSessions;
}

let processEventRings: TenantEventRings | undefined;

function processEventRingStore(): TenantEventRings {
  processEventRings ??= new TenantEventRings(Number(process.env.HYPERCRAWL_EVENT_RING ?? 500));
  return processEventRings;
}

/** Bind the verified HTTP tenant before MCP callbacks cross async boundaries. */
export function createRequestScopedServer(deps: ServerDeps): McpServer {
  return createServer({ ...deps, tenantId: deps.tenantId });
}

/** HTTP builds a protocol server per request but shares one browser store. */
export function createHttpRequestServerFactory(
  deps: ServerDeps,
  browserSessions: BrowserSessionStore = createBrowserSessionStore(process.env),
): () => McpServer {
  return () => createRequestScopedServer({ ...deps, browserSessions });
}

export function createServer(deps: ServerDeps): McpServer {
  const server = new McpServer({ name: "hypercrawl", version: deps.version });
  installRequestDrain(server, () => deps.tenantId);
  // Every registration below is captured; applyToolsets (before return) picks what is listed.
  const toolCatalog = captureToolRegistrations(server);
  if (deps.runTools) registerRunTools(server, { ...deps.runTools, tenantId: () => deps.tenantId });
  // Path-B native capture seam for the hypercrawl_platform tool (see browser-capture.ts).
  const anonCapture = buildBrowserCapture(process.env);
  const anonCaptureAll = buildBrowserCaptureAll(process.env);
  const anonRenderHtml = buildBrowserRenderHtml(process.env);
  const accountCaptures = process.env.DATABASE_URL
    ? buildAccountCaptures(
        { env: process.env, store: new AccountStore(), tenantId: () => deps.tenantId },
        { capture: anonCapture, captureAll: anonCaptureAll, renderHtml: anonRenderHtml },
      )
    : undefined;
  const browserCapture = accountCaptures?.browserCapture ?? anonCapture;
  const browserCaptureAll = accountCaptures?.browserCaptureAll ?? anonCaptureAll;
  const browserRenderHtml = deps.browserRenderHtml ?? accountCaptures?.browserRenderHtml ?? anonRenderHtml;
  const readRouting = deps.readRouting ?? buildReadRouting(process.env, () => deps.tenantId);

  // The stateful browser surface. Capped so a loop of opens cannot exhaust the VM,
  // idle-swept so an abandoned session cannot hold a Chromium context forever.
  const browserSessions = deps.browserSessions ?? processBrowserSessionStore();
  const refStepReceipts = deps.scriptIdempotencyStore ?? defaultScriptReceiptStore(process.env);
  registerBrowserTools(server, browserSessions, deps.resolveStorageState, () => deps.tenantId, {
    ...(refStepReceipts ? { receipts: refStepReceipts } : {}),
    resolveSession: deps.authLoad,
    ...(deps.authMarkFailed ? { markFailed: deps.authMarkFailed } : {}),
  });

  const readLinkedIn = deps.collectorRead ?? buildLinkedInReader(process.env, () => deps.tenantId);
  server.registerTool("hypercrawl_linkedin_read", {
    description: "Read a LinkedIn page in your current Chrome profile through HyperCrawl Collector. " +
      "A profile read returns that member's connectionsUrl; reading it (/search/results/people/?connectionOf=[\"<member id>\"], " +
      "optional network and page 1-100) returns people[] with name, headline, location, degree and profile URL. " +
      "Cookies stay in Chrome. Requires approved LinkedIn page access and a connected Collector. " +
      "When the Collector is not connected, reads the page in this tenant's LinkedIn profile on the server " +
      "(source: vm-profile), set up once with hypercrawl_auth_login_start platform linkedin. " +
      "Supports feed, profile, company, school, network, and job pages " +
      "(/jobs/view/<id>/, /jobs/search/ including currentJobId, and /jobs/collections/). " +
      "A job page adds job with title, company, location, workplaceType, employmentType, pay, postedDate, description, easyApply, and applyUrl. " +
      "No browser actions or cookie replay.",
    inputSchema: { url: egressUrl().optional().describe("Defaults to https://www.linkedin.com/feed/.") },
  }, async ({ url }) => {
    try {
      const { html, ...page } = await readLinkedIn(url ?? "https://www.linkedin.com/feed/");
      const result = {
        ...page,
        ...(isLinkedInPeopleSearchUrl(page.url) ? { people: extractLinkedInPeople(html) } : {}),
        ...(/\/in\/[\w-]+\/$/.test(page.url) ? { connectionsUrl: extractLinkedInConnectionsUrl(html) } : {}),
        ...linkedInJobFields(page.url, html),
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text" as const, text: (error as Error).message }] };
    }
  });

  const AUTH_UNWIRED =
    "auth is not wired on this server. The session store lives in the CLI, so this tool " +
    "is available when the server is started via `hypercrawl serve`. Reporting this rather " +
    "than an empty list, which would read as “no saved sessions”.";

  server.registerTool(
    "hypercrawl_auth_save",
    {
      description:
        "Capture the current logged-in browser session for a domain and store it encrypted, " +
        "so later headless crawls run authenticated. With sessionId, capture directly from " +
        "HyperCrawl's own browser without an extension. Otherwise use the Collector bridge. " +
        "LinkedIn uses hypercrawl_linkedin_read.",
      inputSchema: {
        domain: z.string().describe("Bare domain, e.g. instagram.com; LinkedIn uses hypercrawl_linkedin_read"),
        sessionId: z.string().optional().describe("Owned browser where the user completed login."),
      },
    },
    async ({ domain, sessionId }) => {
      if (sessionId ? !deps.authImport : !deps.authSave) {
        return { isError: true, content: [{ type: "text" as const, text: AUTH_UNWIRED }] };
      }
      try {
        const result = sessionId
          ? await saveBrowserLogin(browserSessions, sessionId, deps.tenantId, domain, deps.authImport!)
          : await deps.authSave!(domain);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          isError: true,
          content: [
            { type: "text" as const, text: `hypercrawl_auth_save failed: ${(err as Error).message}` },
          ],
        };
      }
    },
  );

  server.registerTool(
    "hypercrawl_auth_list",
    {
      description:
        "List the stored authenticated sessions: one entry per saved account (the site's user id, " +
        "for X, Instagram, Facebook and TikTok), when each was saved, and failedAt when a crawl " +
        "with it last landed on the login page. Crawls try working logins first.",
      inputSchema: {},
    },
    async () => {
      if (!deps.authList) {
        return { isError: true, content: [{ type: "text" as const, text: AUTH_UNWIRED }] };
      }
      const entries = await deps.authList();
      return { content: [{ type: "text" as const, text: JSON.stringify(entries, null, 2) }] };
    },
  );

  server.registerTool(
    "hypercrawl_auth_delete",
    {
      description:
        "Delete the stored authenticated session for exactly one domain, so later crawls of it " +
        "run logged out. Fails, rather than reporting success, when no session is stored for it.",
      inputSchema: { domain: z.string().min(1).describe("Bare domain, as hypercrawl_auth_list shows it") },
    },
    async ({ domain }) => {
      if (!deps.authDelete) {
        return { isError: true, content: [{ type: "text" as const, text: AUTH_UNWIRED }] };
      }
      try {
        const removed = await deps.authDelete(domain);
        if (removed === 0) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: `No stored session for ${domain}; nothing deleted.` }],
          };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify({ domain, removed }, null, 2) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `hypercrawl_auth_delete failed: ${(err as Error).message}` }],
        };
      }
    },
  );

  server.registerTool(
    "hypercrawl_account_remove",
    {
      description:
        "Retire one account from the per-platform account pool (for example a permanently banned " +
        "one). Its stored session and proxy pin are deleted. Fails, rather than reporting success, " +
        "when no account has that platform and label.",
      inputSchema: {
        platform: z.string().min(1).describe("Platform id, as hypercrawl_account_list shows it"),
        label: z.string().min(1).describe("Account label, as hypercrawl_account_list shows it"),
      },
    },
    async ({ platform, label }) => {
      if (!deps.accountRemove) {
        return { isError: true, content: [{ type: "text" as const, text: AUTH_UNWIRED }] };
      }
      try {
        const removed = await deps.accountRemove({ platform, label });
        if (removed === 0) {
          return {
            isError: true,
            content: [
              { type: "text" as const, text: `No ${platform} account labelled ${label}; nothing removed.` },
            ],
          };
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ platform, label, removed }, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `hypercrawl_account_remove failed: ${(err as Error).message}` }],
        };
      }
    },
  );

  server.registerTool(
    "hypercrawl_account_save",
    {
      description:
        "Enroll a logged-in session into the per-platform account pool that the native " +
        "social providers (instagram, x, facebook) draw from — pin it to a sticky " +
        "residential proxy so the account always egresses from one IP. Requires the Chrome " +
        "Collector extension connected. Distinct from hypercrawl_auth_save, which stores a " +
        "session per domain for the generic authenticated crawl path.",
      inputSchema: {
        platform: z.string().describe("Platform id: instagram | x | facebook | tiktok (LinkedIn uses hypercrawl_linkedin_read)"),
        label: z.string().describe("Label distinguishing accounts of the same platform, e.g. burner-1"),
        proxy: z.string().optional().describe("Sticky residential exit URL to pin this account to"),
        domain: z.string().optional().describe("Override the capture domain (defaults to the platform's)"),
      },
    },
    async ({ platform, label, proxy, domain }) => {
      if (!deps.accountSave) {
        return { isError: true, content: [{ type: "text" as const, text: AUTH_UNWIRED }] };
      }
      try {
        const result = await deps.accountSave({
          platform,
          label,
          ...(proxy ? { proxyUrl: proxy } : {}),
          ...(domain ? { domain } : {}),
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          isError: true,
          content: [
            { type: "text" as const, text: `hypercrawl_account_save failed: ${(err as Error).message}` },
          ],
        };
      }
    },
  );

  server.registerTool(
    "hypercrawl_auth_login_start",
    {
      description:
        "Start a guided login: HyperCrawl opens the platform's login page in a real browser on " +
        "its own server, behind the sticky residential exit the account will keep, and returns a " +
        "private liveUrl. Give the person the liveUrl; they log in there (including any code or " +
        "captcha), and the session is saved to the account pool automatically the moment the " +
        "platform sets its login cookie. No Chrome extension. The link expires in 10 minutes. " +
        "Check progress with hypercrawl_auth_login_status, then hypercrawl_account_verify. " +
        "LinkedIn is different: the login runs in this tenant's own persistent browser profile on the " +
        "server and its cookies are never exported or pooled; hypercrawl_linkedin_read then reads " +
        "through that profile when the Collector is not connected.",
      inputSchema: {
        platform: z.string().describe("Platform id: x | linkedin | instagram | facebook | tiktok"),
        label: z.string().describe("Label for this account in the pool, e.g. alice"),
      },
    },
    async ({ platform, label }) => {
      if (!deps.guidedLogin) {
        return { isError: true, content: [{ type: "text" as const, text: AUTH_UNWIRED }] };
      }
      try {
        const started = await deps.guidedLogin.start({ platform, label, tenantId: deps.tenantId ?? "local" });
        return { content: [{ type: "text" as const, text: JSON.stringify(started, null, 2) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `hypercrawl_auth_login_start failed: ${(err as Error).message}` }],
        };
      }
    },
  );

  server.registerTool(
    "hypercrawl_auth_login_status",
    {
      description:
        "Report a guided login's state: waiting (link open, not logged in yet), saved (session " +
        "is in the account pool), failed (with the reason), or expired.",
      inputSchema: { loginId: z.string().describe("loginId from hypercrawl_auth_login_start") },
    },
    async ({ loginId }) => {
      const status = deps.guidedLogin?.status(loginId);
      if (!status) {
        return { isError: true, content: [{ type: "text" as const, text: "no such login on this server" }] };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }] };
    },
  );

  server.registerTool(
    "hypercrawl_account_list",
    {
      description:
        "List the pooled accounts (per platform), with each account's health, ban count, " +
        "cooldown, and pinned proxy.",
      inputSchema: {},
    },
    async () => {
      if (!deps.accountList) {
        return { isError: true, content: [{ type: "text" as const, text: AUTH_UNWIRED }] };
      }
      const accounts = await deps.accountList();
      return { content: [{ type: "text" as const, text: JSON.stringify(accounts, null, 2) }] };
    },
  );

  server.registerTool(
    "hypercrawl_account_verify",
    {
      description:
        "Live-verify a pooled account: drive its saved session to a canonical profile, check the " +
        "native engine actually extracts data, and write the health back (healthy on success, " +
        "cooling otherwise). Catches an expired/blocked login before it reaches real traffic.",
      inputSchema: {
        platform: z.string().describe("Platform id, e.g. instagram"),
        label: z.string().describe("The account label to verify"),
      },
    },
    async ({ platform, label }) => {
      if (!deps.accountVerify) {
        return { isError: true, content: [{ type: "text" as const, text: AUTH_UNWIRED }] };
      }
      try {
        const result = await deps.accountVerify({ platform, label });
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          isError: true,
          content: [
            { type: "text" as const, text: `hypercrawl_account_verify failed: ${(err as Error).message}` },
          ],
        };
      }
    },
  );

  registerAnalyzeTools(server, {
    fetchHtml: (u) => deps.fetchHtml(u),
    // Registry exposes findByDomain (not the plan's listByDomain), returning
    // Template[] whose `tools` is a direct field — there is no `.data` wrapper.
    listTools: async (domain) => {
      const templates = await deps.registry.findByDomain(deps.tenantId, domain);
      return templates.flatMap((t) => t.tools ?? []) as unknown as StoredTool[];
    },
  });

  // Retain acquisition records so metrics/events/speed can report on them. The
  // ring is fed by tapping the metric emission the acquire runner already does,
  // so there is exactly one place records are produced. It is process-owned and
  // per tenant: a ring built here died with each per-request HTTP server.
  const eventRings = deps.eventRings ?? processEventRingStore();
  const eventRing = () => eventRings.for(deps.tenantId);
  const sessionNotices = deps.sessionNotices ?? processSessionNoticeStore();
  const baseEmit =
    deps.emitAcquireMetric ??
    ((r: AcquireRecord) => console.error(`[hypercrawl:metric] ${JSON.stringify(r)}`));
  // Object.create (not a spread) so the live `tenantId` getter on `deps` is
  // INHERITED rather than evaluated once: spreading `{ ...deps }` would read the
  // getter now and freeze the process-default tenant into the acquire runner,
  // defeating per-request tenancy. The prototype chain keeps the read live, and
  // emitAcquireMetric is set as an own property over it.
  const acquireDeps: ServerDeps = Object.create(deps);
  acquireDeps.emitAcquireMetric = (r: AcquireRecord) => {
    eventRing().push(r);
    baseEmit(r);
  };
  const acquireRunner = buildAcquireRunner(acquireDeps);
  registerOpsTools(server, {
    get ring() {
      return eventRing();
    },
    get sessionNotices() {
      return sessionNotices.for(deps.tenantId);
    },
    get extension() {
      return extensionRing(deps.tenantId);
    },
    version: deps.version,
    ...(deps.doctor ? { doctor: deps.doctor } : {}),
  });
  // Stateful change tracking needs the DB; without one the seam stays absent and
  // crawl_site's track flag degrades loud (same gating as CapabilityMemory above).
  const snapshotStore = process.env.DATABASE_URL ? new SnapshotStore() : undefined;
  registerSiteTools(server, {
    fetchHtml: deps.fetchHtml,
    registry: deps.registry,
    tenantId: deps.tenantId,
    runAcquire: acquireRunner,
    ...(deps.recordSpend ? { recordSpend: deps.recordSpend } : {}),
    ...(snapshotStore
      ? {
          snapshots: {
            load: (t: string, s: string) => snapshotStore.loadSnapshot(t, s),
            save: (t: string, snap: CrawlSnapshotLike) => snapshotStore.saveSnapshot(t, snap),
          },
        }
      : {}),
  });
  registerTrackTools(server, {
    tenantId: () => deps.tenantId,
    ...(snapshotStore
      ? {
          snapshots: {
            list: (t: string) => snapshotStore.listSnapshots(t),
            load: (t: string, s: string) => snapshotStore.loadSnapshot(t, s),
            delete: (t: string, s: string) => snapshotStore.deleteSnapshot(t, s),
          },
        }
      : {}),
  });

  server.registerTool(
    "hypercrawl_status",
    { description: "Report HyperCrawl version and registry tool count.", inputSchema: {} },
    async () => {
      const count = (await deps.registry.listAll(deps.tenantId)).length;
      return { content: [{ type: "text" as const, text: `HyperCrawl ${deps.version} — ${count} site templates in registry.` }] };
    },
  );

  // The DIRECTLY-ADDRESSED platform entry point. acquire() can only reach a provider
  // through a URL, so URL-less capabilities (search, hashtags, handles) had no caller.
  // Both failure paths name what IS available — a wrong call teaches the right one.
  server.registerTool(
    "hypercrawl_platform",
    {
      description:
        "Extract STRUCTURED records from a supported platform by capability, without needing a URL. " +
        "Use this for requests the acquire() ladder cannot route — searches, hashtags, handles — " +
        "e.g. {platform:'reddit', capability:'search', input:{q:'...'}}. Returns " +
        "{kind, records[], costUsd, engine}; `records` carries the platform's own structured " +
        "fields (scores, engagement, timestamps), not rendered prose. Pass `url` instead of " +
        "`input` to address a specific page.",
      inputSchema: {
        platform: z.string().describe("Provider id, e.g. 'reddit' | 'beehiiv' | 'linkedin'."),
        capability: z
          .enum(["profile", "posts", "events", "guests", "search", "comments", "company", "followers"])
          .describe("Which capability to invoke. Must be one the provider declares."),
        input: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Provider-specific input, e.g. {q:'...'} for a Reddit search."),
        url: egressUrl().optional().describe("Address a specific page instead of `input`."),
        limit: z.number().int().positive().optional(),
        purpose: z.string().max(300).optional().describe(
          "Why you want this. On X it helps choose between a free logged-out read of the newest posts " +
          "and a metered signed-in read: say so if you need older history.",
        ),
      },
    },
    async ({ platform, capability, input, url, limit, purpose }) => {
      const provider = resolveProviderById(platform);
      if (!provider) {
        const available = PROVIDERS.map((p) => p.id).sort().join(", ");
        return {
          content: [
            {
              type: "text" as const,
              text: `hypercrawl_platform: no provider with id "${platform}". Available: ${available}.`,
            },
          ],
        };
      }
      if (!provider.capabilities.includes(capability)) {
        return {
          content: [
            {
              type: "text" as const,
              text:
                `hypercrawl_platform: provider "${platform}" does not support "${capability}". ` +
                `Supports: ${provider.capabilities.join(", ")}.`,
            },
          ],
        };
      }
      const mismatch = platformUrlMismatch(platform, url);
      if (mismatch) {
        return { content: [{ type: "text" as const, text: mismatch }] };
      }

      if ((url && isLinkedInUrl(url)) || platform === "linkedin") {
        return { isError: true, content: [{ type: "text" as const, text:
          "LinkedIn structured API capture is disabled. Use hypercrawl_linkedin_read for current-profile page content." }] };
      }
      const platformCookies =
        platform === "luma" && capability === "guests" && deps.getCookies
          ? await deps.getCookies("lu.ma")
          : undefined;
      const unavailable: string[] = [];
      const result = await platformFetch(
        { capability, url, input: { ...input, platform }, limit, ...(purpose ? { purpose } : {}) },
        {
          onUnavailable: (reason) => unavailable.push(reason),
          cookies: platformCookies,
          cookieHeader: process.env.HYPERCRAWL_LUMA_COOKIE_HEADER,
          ...(browserCapture ? { browserCapture } : {}),
          ...(browserCaptureAll ? { browserCaptureAll } : {}),
          ...(browserRenderHtml ? { browserRenderHtml } : {}),
          ...readRouting,
        },
      );
      if (!result) {
        return {
          content: [
            {
              type: "text" as const,
              // A provider that said why (an HTTP refusal) is reported as such;
              // only an unexplained null keeps the generic wording.
              text: unavailable.length > 0
                ? `hypercrawl_platform: "${platform}" could not fetch this request: ${unavailable.join("; ")}.`
                : `hypercrawl_platform: "${platform}" returned no result for this request ` +
                  `(inapplicable input or unavailable credential).`,
            },
          ],
        };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.registerTool(
    "hypercrawl_crawl_public",
    {
      description:
        "Read one anonymous public HTTP(S) page as markdown. Uses bounded HTTP GET only: " +
        "no browser, saved sessions, scripts, actions, or fallback. Private destinations " +
        "and cross-host redirects are refused; empty or challenge pages return an error.",
      inputSchema: publicCrawlInput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ url }) => crawlPublicResult(url),
  );
  // One public read path: hypercrawl_crawl_public is hypercrawl_crawl with public:true.
  async function crawlPublicResult(url: string) {
    return { content: [{ type: "text" as const, text: await readPublicMarkdown(url) }] };
  }

  /** A page the plain fetch may serve: no platform route, no residential-only host, no LinkedIn. */
  const plainFetchable = (url: string) => Boolean(deps.fetchPlain) && !isLinkedInUrl(url) &&
    !resolveProviderByUrl(url) && !staysOnRoutedRead(url) && !requiresIpRoyalProxy(url);
  /** A stored login for the page keeps the read on the render path (a lookup error counts as one). */
  const hasStoredLogin = async (url: string): Promise<boolean> => {
    if (!deps.resolveStorageState) return false;
    try { return Boolean(await deps.resolveStorageState(url)); } catch { return true; }
  };

  server.registerTool(
    "hypercrawl_crawl",
    {
      description:
        "Fetch a URL and return LLM-ready markdown. Tries a plain HTTP fetch first and uses the " +
        "rendered browser only when the fetched page is blocked, an app shell or too thin " +
        "(`_meta.via` says which served it; fetchFirst=false always renders). For SPA/search portals, " +
        "pass waitUntil='networkidle' and actions (click/fill/wait) to drive the page before capture. " +
        "Pass includeData=true to also surface the data BEHIND the page — embedded JSON payloads " +
        "and detected frameworks — as a structured JSON block (ignored when format='html'). " +
        "When a YouTube or HTML5 <video> player is clearly present, prefers a caption transcript " +
        "and otherwise attaches up to 6 PNG frame images so video pages are not empty text shells. " +
        "public=true is hypercrawl_crawl_public: an anonymous bounded HTTP GET only.",
      inputSchema: z.object({
        url: egressUrl(),
        format: z.enum(["markdown", "html"]).optional(),
        waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
        actions: z.array(actionSchema).optional(),
        includeData: z.boolean().optional(),
        backend: backendSchema,
        headless: headlessSchema,
        fetchFirst: z.boolean().optional(),
        public: z.boolean().optional(),
      }).catchall(z.unknown()),
    },
    async (args) => {
      if (args.public === true) return crawlPublicResult(args.url);
      // Match REST /v1/crawl: fetch failures become structured envelopes
      // (UNREACHABLE / TIMEOUT / …) instead of raw Playwright strings (#230).
      const { url, format, waitUntil, actions, includeData, backend, headless } = args;
      const { classifyCrawlBody, classifyCrawlError, fetchCrawlPage } = await import("./site-tools.js");
      const budget = scrapeTimeoutMs(args.budgetMs);
      if (budget === "invalid") {
        return {
          isError: true,
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              url,
              blocked: true,
              code: "INVALID",
              error: "budgetMs must be a positive integer",
            }),
          }],
        };
      }
      // One deadline for the whole page: the caller's budget (short values already raised), else the
      // default page budget (HYPERCRAWL_PAGE_BUDGET_MS). null only when that setting is 0.
      const deadlineAt = pageDeadlineAt(budget);
      let html: string;
      // What the fetch layer knew about the body: HTTP status and the ladder's blocked flag.
      let page: import("./site-tools.js").CrawlPage = { html: "" };
      let via: "fetch" | "render" = "render";
      // Why a render happened instead of the plain fetch; reported in _meta.fetchFirst.
      let fetchFirstReason = "skipped";
      try {
        // Fetch first: a plain GET, accepted only when it reads as a real page. Anything that
        // drives or identifies the page (actions, waitUntil, backend, headless, html/data output),
        // a platform route, or a stored login keeps the render path exactly as before.
        const fetchEligible = format !== "html" && !includeData && !waitUntil &&
          !actions?.length && !backend && headless === undefined && plainFetchable(url);
        const storedLogin = fetchEligible && await hasStoredLogin(url);
        let fetched: string | undefined;
        if (fetchEligible && !storedLogin) {
          const ff = await fetchFirst(
            url,
            { fetch: (u) => deps.fetchPlain!(u, { deadlineAt }) },
            {
              enabled: args.fetchFirst !== false && fetchFirstEnabled(process.env),
              // The crawl's own body checks (challenge markers, WAF denial, soft 404, empty) would
              // refuse this page after the fact; let the render path try instead.
              reject: (h, status) => classifyCrawlBody(h, { rendered: false, url, status })?.code ?? null,
            },
          );
          if (ff.via === "fetch") { fetched = ff.html; via = "fetch"; } else fetchFirstReason = ff.reason;
        }
        const captureOpts = {
          actions: actions as CrawlAction[] | undefined,
          ...(backend ? { backend } : {}),
          ...(headless !== undefined ? { headless } : {}),
          deadlineAt,
        };
        // The render keeps the document's status and the ladder's blocked verdict (fetchPage),
        // so the body check below sees a 403 / challenge without a marker phrase.
        const renderPage = async (u: string, o: FetchOpts) => {
          if (!deps.fetchPage) return { html: await deps.fetchHtml(u, o) };
          const p = await deps.fetchPage(u, o);
          return { html: p.html, blocked: p.blocked, ...(p.status !== undefined ? { status: p.status } : {}) };
        };
        // When waitUntil is omitted, fetchCrawlPage retries EMPTY SPA shells
        // once with `load` (prospeo #230). Explicit waitUntil is honored as-is.
        page = fetched !== undefined
          ? { html: fetched }
          : waitUntil
          ? await renderPage(url, { ...captureOpts, waitUntil })
          : await fetchCrawlPage(
              (u, o) => renderPage(u, { ...captureOpts, ...o }),
              url,
              { deadlineAt },
            );
        html = page.html;
      } catch (err) {
        const envelope = classifyCrawlError(err);
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify({ url, blocked: true, ...envelope }) }],
        };
      }
      await deps.registry.recordRequest(deps.tenantId, new URL(url).hostname, "ok");
      if (includeData && format !== "html") {
        const { markdown, embedded, frameworks, dataHints } = extractPageData(html);
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ markdown, embedded, frameworks, dataHints }, null, 2) }],
        };
      }
      if (format === "html") {
        return { content: [{ type: "text" as const, text: html }] };
      }
      // Same classifier as REST /v1/crawl: challenge/empty are errors, but a
      // video transcript or frames can rescue an otherwise EMPTY shell (#230).
      const { crawlWithVideoEnrichment, videoCrawlContentBlocks } = await import("./crawl-video.js");
      const bodyProblem = classifyCrawlBody(html, {
        url,
        rendered: via !== "fetch",
        ...(page.status !== undefined ? { status: page.status } : {}),
        ...(page.blocked !== undefined ? { blocked: page.blocked } : {}),
      });
      const enriched = await crawlWithVideoEnrichment(html, url, { deadlineAt });
      if (bodyProblem && bodyProblem.code !== "EMPTY") {
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify({ url, blocked: true, ...bodyProblem }) }],
        };
      }
      // Soft-404 / EMPTY from classifyCrawlBody is only rescued by real video
      // enrichment — not by boilerplate markdown that crawlHasUsableContent
      // would count as success (#230 lincoln Document Not Found).
      if (bodyProblem?.code === "EMPTY" && !enriched.video) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify({ url, blocked: true, ...bodyProblem }) }],
        };
      }
      if (!enriched.usable) {
        const envelope = bodyProblem ?? {
          code: "EMPTY" as const,
          retryable: false,
          error: "upstream answered 200 but the body had no usable content",
        };
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify({ url, blocked: true, ...envelope }) }],
        };
      }
      return {
        content: videoCrawlContentBlocks(enriched),
        _meta: { via, ...(via === "render" ? { fetchFirst: fetchFirstReason } : {}) },
      };
    },
  );

  if (snapshotFeatureEnabled()) {
    registerSnapshotRead(server, {
      ...(deps.fetchSnapshot ? { fetchSnapshot: deps.fetchSnapshot } : {}),
      // Fetch first, exactly as the markdown read decides it.
      ...(deps.snapshotFromHtml ? { snapshotFromHtml: deps.snapshotFromHtml } : {}),
      ...(deps.fetchPlain && deps.snapshotFromHtml ? {
        fetchFirst: {
          fetchPlain: deps.fetchPlain,
          snapshotFromHtml: deps.snapshotFromHtml,
          eligible: async (url: string) => plainFetchable(url) && !(await hasStoredLogin(url)),
        },
      } : {}),
      recordOk: (host) => deps.registry.recordRequest(deps.tenantId, host, "ok"),
    });
  }

  server.registerTool(
    "hypercrawl_data",
    {
      description:
        "Acquire the DATA behind a page via the three-tier waterfall: (1) browserless replay of a " +
        "learned API template, (2) hydration (structured JSON embedded in the rendered HTML), " +
        "(3) markdown floor. Pass `needle` (a substring you expect in the data) to target the right " +
        "payload. Returns the structured AcquireResult {source, data?, embedded?, markdown?, learned?} as JSON. " +
        "Pass learn=true to open a one-time recording browser pass that discovers and persists the " +
        "page's data API, so every subsequent call short-circuits to browserless replay.",
      inputSchema: {
        url: egressUrl(),
        needle: z.string().optional(),
        learn: z.boolean().optional(),
        backend: backendSchema,
        headless: headlessSchema,
      },
    },
    async ({ url, needle, learn, backend, headless }) => {
      if (isLinkedInUrl(url)) {
        const { html, ...page } = await readLinkedIn(url);
        return { content: [{ type: "text" as const, text: JSON.stringify({
          source: "markdown", markdown: htmlToMarkdown(html), page: { ...page, ...linkedInJobFields(page.url, html) },
        }) }] };
      }
      // Per-job capture options threaded into the browser tiers of the waterfall
      // (hydration / markdown). Omitted => unchanged default. The same backend/headless
      // now also steer the learn recording session (Batch 2 backendizes that path), so a
      // puppeteer data job records its data API on the stealth backend too.
      const captureOpts: FetchOpts = {
        ...(backend ? { backend } : {}),
        ...(headless !== undefined ? { headless } : {}),
      };
      // For learn=true: an injected learnApi (tests) keeps the explicit two-call
      // contract; otherwise build a one-pass pair so the single HTML render also
      // captures the data API — no second browser launch. The recording session opens
      // on the requested backend (parity with the non-learn capture above).
      const onePass =
        learn && !deps.learnApi
          ? defaultSinglePassLearn({
              ...(backend ? { backend } : {}),
              ...(headless !== undefined ? { headless } : {}),
            })
          : null;
      const learnDeps = learn
        ? onePass
          ? { fetchHtml: onePass.fetchHtml, learnApi: onePass.learnApi }
          : { learnApi: deps.learnApi! }
        : {};
      // The registry is async, but acquireData's findApiTemplate is a sync hook
      // (it lives in the core engine, unchanged). Pre-resolve the per-tenant API
      // template up front and hand acquireData a memoized sync lookup that returns
      // it for the matching host/path. Behavior is identical: a hit replays
      // browserlessly, a miss falls through to the browser tiers.
      const preApi = await deps.registry.findApiTemplate(deps.tenantId, hostOfApi(url), pathOfApi(url));
      const result = await acquireData(url, needle ?? "", {
        replay: deps.replayApi ?? defaultReplayApi,
        fetchHtml: (u) => deps.fetchHtml(u, captureOpts),
        findApiTemplate: (d, p) => {
          if (!preApi) return null;
          if (preApi.meta.domain !== d) return null;
          if (p !== undefined && preApi.template.url_pattern !== p) return null;
          return { request: preApi.meta.request };
        },
        // storeApiTemplate is fire-and-forget in the waterfall (maybeLearn does
        // not await it); kick off the async upsert without blocking the result.
        storeApiTemplate: (d, p, req) => {
          void deps.registry
            .upsertApiTemplate(deps.tenantId, toApiTemplateMeta(d, p, req, () => new Date()))
            .catch((err) => console.error("hypercrawl_data: upsertApiTemplate failed (non-fatal)", err));
        },
        ...(deps.responseCache ? { responseCache: deps.responseCache, cacheScope: deps.tenantId } : {}),
        ...learnDeps,
      });
      // The waterfall is the ladder's tier 1, free of model spend. A markdown floor is
      // recorded as unsuccessful, the same rule acquire() applies to a data intent.
      acquireDeps.emitAcquireMetric!(
        toAcquireRecord(url, {
          tier: 1, via: result.source, costUsd: 0, slotSeconds: 0, attempts: [],
          blocked: result.source === "markdown",
          ...(result.source === "markdown" ? { reason: "no structured data (markdown floor)" } : {}),
        }),
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.registerTool(
    "hypercrawl_acquire",
    {
      description:
        "Acquire the DATA behind a page by running the capability LADDER, not the raw " +
        "waterfall: the cheap data waterfall (API replay / hydration / markdown) is tried " +
        "first, but — unlike hypercrawl_data — a markdown FLOOR or empty payload does NOT " +
        "count as success for a data intent, so acquire() CLIMBS the ladder — a learned extract " +
        "tool, then a DOM agent, then the vision loop, then the per-domain specialist (e.g. " +
        "LinkedIn -> current Chrome Collector) — instead of silently returning boilerplate (finding F5). Bound the " +
        "escalation with `maxUsd` and/or `maxSlotSeconds` (the Hermes-agent budget axis); a " +
        "matched specialist or learned memory starts higher and skips the cheap rungs. Pass " +
        "`needle` (a substring you expect in the data) to steer success: a rung whose data lacks " +
        "the needle is rejected and the climb continues. Returns the AcquireOutcome {data?, " +
        "markdown?, tier, costUsd, slotSeconds, blocked, reason?, via, confidence?, attempts} — an " +
        "intent-aware result with a full per-rung cost ledger. When no structured data carries the " +
        "needle but it is verified in the page's main text, via is `text-verified` with a lower " +
        "`confidence` and data {match, text, context}; a page no rung can satisfy is a LOUD blocked " +
        "outcome, not a quiet floor. Fetch first: the cheap rungs run on a plain HTTP GET of the page " +
        "before any browser opens, and `served` on the result says `fetch` (no browser) or `render` " +
        "(`fetchFirst=false` or HYPERCRAWL_FETCH_FIRST=0 always renders).",
      inputSchema: {
        url: egressUrl(),
        needle: z.string().optional(),
        maxUsd: z.number().positive().optional(),
        maxSlotSeconds: z.number().positive().optional(),
        backend: backendSchema,
        headless: headlessSchema,
        fetchFirst: z.boolean().optional(),
      },
    },
    async ({ url, needle, maxUsd, maxSlotSeconds, backend, headless, fetchFirst: fetchFirstArg }) => {
      // The full ladder wiring lives in buildAcquireRunner (shared with crawl_site);
      // this handler just runs it for one URL and wraps the AcquireOutcome as content.
      const outcome = await acquireRunner(url, {
        ...(needle !== undefined ? { needle } : {}),
        ...(maxUsd !== undefined ? { maxUsd } : {}),
        ...(maxSlotSeconds !== undefined ? { maxSlotSeconds } : {}),
        ...(backend ? { backend } : {}),
        ...(headless !== undefined ? { headless } : {}),
        ...(fetchFirstArg === false ? { fetchFirst: false } : {}),
      });
      return { content: [{ type: "text" as const, text: JSON.stringify(outcome, null, 2) }] };
    },
  );

  server.registerTool(
    "hypercrawl_tools",
    {
      description: "List generated site tools in the registry, optionally filtered by domain.",
      inputSchema: { domain: z.string().optional() },
    },
    async ({ domain }) => {
      const templates = domain
        ? await deps.registry.findByDomain(deps.tenantId, domain)
        : await deps.registry.listAll(deps.tenantId);
      const lines = templates.flatMap((t) => t.tools.map((tool) => `${t.domain}  ${tool.name} — ${tool.description}`));
      return { content: [{ type: "text" as const, text: lines.length ? lines.join("\n") : "No tools in registry." }] };
    },
  );

  registerRegistryTools(server, { registry: deps.registry, tenantId: () => deps.tenantId });

  server.registerTool(
    "hypercrawl_extract",
    {
      description: "Run a generated extract tool against a URL and return matched fields.",
      inputSchema: {
        url: egressUrl(),
        domain: z.string(),
        tool: z.string(),
        backend: backendSchema,
        headless: headlessSchema,
      },
    },
    async ({ url, domain, tool, backend, headless }) => {
      const templates = await deps.registry.findByDomain(deps.tenantId, domain);
      const def = templates.flatMap((t) => t.tools).find((t) => t.name === tool);
      if (!def) {
        return { isError: true, content: [{ type: "text" as const, text: `Tool ${tool} not found for ${domain}.` }] };
      }
      if (def._ghost_meta.type === "api") {
        // An API-replay template has no fields; running it here returned `{}`,
        // which read as a broken tool. Point at the tool that replays it.
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text:
                `${tool} is a saved API request for ${domain}${def._ghost_meta.url_pattern}, not a field ` +
                `extractor. Call hypercrawl_data with a matching URL to replay it.`,
            },
          ],
        };
      }
      const { result, cached } = await extractWithCache({
        ...(deps.extractCache ? { cache: deps.extractCache } : {}),
        tenantId: deps.tenantId,
        domain,
        tool,
        url,
        fetchHtml: () =>
          deps.fetchHtml(url, {
            ...(backend ? { backend } : {}),
            ...(headless !== undefined ? { headless } : {}),
          }),
        run: (html) => runExtractTool(def, html),
      });
      // Self-repair: persist any heal-recovered selectors back into the template
      // so the repair survives across requests. Non-fatal — a write failure must
      // not break the extract response. Cached hits have empty healed.
      for (const [field, h] of Object.entries(result.healed)) {
        deps.registry
          .promoteHealedSelector(deps.tenantId, domain, def._ghost_meta.url_pattern, field, h)
          .catch((err) => console.error("hypercrawl_extract: promoteHealedSelector failed (non-fatal)", err));
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ ...result, cached }, null, 2) }],
      };
    },
  );

  server.registerTool(
    "hypercrawl_generate_public",
    {
      description:
        "Generate extract-only tools from one anonymous public HTTP(S) page and save them in the " +
        "authenticated tenant's registry, replacing tools for the same site and path. Uses bounded " +
        "HTTP GET and the configured LLM, which may incur model usage. No browser, saved sessions, " +
        "scripts, actions, private destinations, or recovery providers. Does not execute generated tools.",
      inputSchema: publicGenerateInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (input) => generatePublicResult(input),
  );
  async function generatePublicResult(input: unknown) {
    const template = await generatePublicTemplate(input, deps);
    return { content: [{ type: "text" as const,
      text: `Generated ${template.tools.length} public extract tools for ${template.domain}: ${template.tools.map((tool) => tool.name).join(", ")}.`,
    }] };
  }

  server.registerTool(
    "hypercrawl_generate",
    {
      description: "Generate reusable scraping tools for a URL's site using the configured LLM, and save them to the registry. " +
        "public=true is hypercrawl_generate_public (anonymous bounded GET, extract-only tools).",
      inputSchema: { url: egressUrl(), public: z.boolean().optional() },
    },
    async ({ url, public: isPublic }) => {
      if (isPublic === true) return generatePublicResult({ url });
      if (!deps.generate) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Tool generation is not configured: set HYPERCRAWL_LLM=1 and ANTHROPIC_API_KEY, or "
                + "HYPERCRAWL_LLM_PROVIDER=hermes with HERMES_LLM_URL, and pass a `generate` dep.",
            },
          ],
        };
      }
      const template = await runTemplateGeneration({ url }, deps);
      const names = template.tools.map((t) => t.name).join(", ");
      return {
        content: [
          {
            type: "text" as const,
            text: `Generated ${template.tools.length} tools for ${template.domain}: ${names || "(none)"}.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "hypercrawl_cookie_sync",
    {
      description: "Check cookie access for a domain. Prefer the connected Collector. When the Collector is unavailable, not connected, or returned nothing, say so and include the stored session's age. A known-expired stored session is an error. Returns source and count, never cookie values.",
      inputSchema: { domain: z.string().min(1) },
    },
    async ({ domain }) => {
      try {
        const access = await cookieAccess(domain, deps);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ domain, ...access,
                usage: access.source === "stored"
                  ? `${access.warning} Use hypercrawl_crawl or hypercrawl_browser_open with authDomain only if this stored session is still signed in.`
                  : "Live Collector cookies are available. Use hypercrawl_auth_save to persist this login for later crawls." }),
            },
          ],
        };
      } catch (error) {
        return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : "cookie sync failed" }] };
      }
    },
  );

  server.registerTool(
    "hypercrawl_agent",
    {
      description:
        "Autonomous browse-AND-act agent: given a goal + start URL, an LLM drives a live " +
        "browser under an allowlist + budget guard until it finishes. Returns the structured " +
        "result (data/finalUrl/finalMarkdown/transcript/stoppedReason for the DOM driver, " +
        "stoppedReason/finalUrl/finalText/transcript for the vision driver). Two driving " +
        "modalities, selected with `driver`: \"dom\" (DEFAULT) uses DOM snapshots + " +
        "read_page/click/type/navigate tools — fast, structured, schema-constrainable; " +
        "\"vision\" uses Anthropic Computer Use (screenshot -> click-at-x/y/type/key/scroll) " +
        "for targets where DOM snapshots fail (canvas UIs, heavy obfuscation, visual-only " +
        "controls). `schema` and `allowActions` apply to the DOM driver only.",
      inputSchema: {
        url: egressUrl(),
        goal: z.string().min(1),
        // Driving modality. "dom" (default) = the Batch 2 DOM agent; "vision" = the
        // Batch 3 Computer-Use loop. Omitted => "dom", so existing callers are unchanged.
        driver: z.enum(["dom", "vision"]).optional(),
        schema: z.record(z.string(), z.unknown()).optional(),
        allowDomains: z.array(z.string()).optional(),
        allowActions: z.array(z.string()).optional(),
        maxSteps: z.number().optional(),
        maxUsd: z.number().optional(),
        // Per-job browser runtime: "puppeteer" runs the agent on the stealth backend.
        // Omitted => playwright (unchanged default). headless:false opens a real window.
        backend: z.enum(["playwright", "puppeteer"]).optional(),
        headless: z.boolean().optional(),
        // DOM driver read_page mode: "dom" (default) or "aria" (accessibility tree with refs,
        // far fewer tokens; Playwright only, Puppeteer keeps dom).
        snapshot: z.enum(["aria", "dom"]).optional(),
      },
    },
    async ({ url, goal, driver, schema, allowDomains, allowActions, maxSteps, maxUsd: requestedMaxUsd, backend, headless, snapshot }) => {
      if (isLinkedInUrl(url)) return { isError: true, content: [{ type: "text" as const, text: LINKEDIN_PROFILE_REQUIRED }] };
      const tenantId = deps.tenantId;
      // Daily spend quota: refused once the day is spent, else clamped to what is left.
      let maxUsd: number;
      try {
        maxUsd = await clampToDailyBudget(deps, requestedMaxUsd ?? 1.0);
      } catch (error) {
        if (isQuotaExceeded(error)) return quotaToolResult(error);
        throw error;
      }
      let host: string;
      try {
        host = new URL(url).hostname.replace(/^www\./, "");
      } catch {
        return { isError: true, content: [{ type: "text" as const, text: `Invalid url: ${url}` }] };
      }

      // --- Vision driver path (Batch 3): the Computer-Use loop. -----------------------
      // The vision loop owns its own page lifecycle + step/cost guards and has no
      // allowDomains/allowActions/schema surface (it drives raw mouse/keyboard, not a
      // tool allowlist), so those DOM-only fields are intentionally NOT threaded here.
      // backend/headless still apply (they open the page); headless defaults to FALSE in
      // the loop itself (headful is the vision norm) when omitted.
      // LLM rungs are opt-in (HYPERCRAWL_LLM=1); an injected runner is an explicit opt-in.
      const llm = () => loadLlmRungs(process.env);
      if (driver === "vision") {
        const visionEnv = { ...process.env };
        const mod = deps.runVisionLoop ? await llm()?.catch(() => undefined) : await llm();
        if (!deps.runVisionLoop && !mod) throw new Error(LLM_DISABLED);
        const visionProvider = mod?.resolveVisionProvider(visionEnv);
        const visionConfig: VisionLoopConfig = {
          goal,
          url,
          // The vision loop's guards are mandatory; default conservatively (a vision step
          // is a screenshot + a model call). These mirror the DOM agent's defaults so the
          // tool's budget story is consistent across drivers.
          maxSteps: maxSteps ?? 25,
          maxUsd,
          ...(backend !== undefined ? { backend } : {}),
          ...(headless !== undefined ? { headless } : {}),
          apiKey: visionEnv.ANTHROPIC_API_KEY,
          ...(mod ? mod.visionTransportFromEnv(visionProvider!, visionEnv) : {}),
          };
        let visionResult: VisionLoopResult;
        try {
          visionResult = await withBrowserContext("agent", tenantId, () => deps.runVisionLoop
          ? deps.runVisionLoop(visionConfig)
          : mod!.runVisionToolDefault(visionConfig, visionProvider!, visionEnv));
        } catch (error) {
          if (isQuotaExceeded(error)) return quotaToolResult(error);
          throw error;
        }
        ledgerSpend(deps.recordSpend, "agent", tenantId, visionResult.usdSpent);
        return { content: [{ type: "text" as const, text: JSON.stringify(visionResult, null, 2) }] };
      }

      // --- DOM driver path (default, Batch 2): the read_page/click/type/navigate agent. -
      let actions: ToolType[];
      if (allowActions && allowActions.length > 0) {
        const bad = allowActions.filter((a) => !isToolType(a));
        if (bad.length) {
          return { isError: true, content: [{ type: "text" as const, text: `Unknown allowActions: ${bad.join(", ")}` }] };
        }
        actions = allowActions.filter(isToolType);
      } else {
        actions = [...ALL_TOOL_TYPES];
      }
      const config: AgentRunConfig = {
        goal,
        startUrl: url,
        guard: {
          allowDomains: allowDomains && allowDomains.length > 0 ? allowDomains : [host],
          allowActions: actions,
          maxSteps: maxSteps ?? 25,
          maxUsd,
          timeoutMs: 300000,
        },
        ...(schema ? { schema } : {}),
        ...(snapshot ? { snapshot } : {}),
      };
      // Injected runAgent (tests) takes only config; the real default path also honors the
      // per-job backend/headless selection (it actually opens a browser).
      const mod = deps.runAgent ? undefined : await llm();
      if (!deps.runAgent && !mod) throw new Error(LLM_DISABLED);
      let result: AgentResult;
      try {
        result = await withBrowserContext("agent", tenantId, () => deps.runAgent
          ? deps.runAgent(config)
          : mod!.defaultRunAgent(config, {
              ...(backend !== undefined ? { backend } : {}),
              ...(headless !== undefined ? { headless } : {}),
            }));
      } catch (error) {
        if (isQuotaExceeded(error)) return quotaToolResult(error);
        throw error;
      }
      ledgerSpend(deps.recordSpend, "agent", tenantId, result.usdSpent);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.registerTool(
    "hypercrawl_apply",
    {
      // ‼️ The description LEADS with the safety contract: this tool does NOT submit unless the
      // caller explicitly passes confirm:true. The default is a dry-run preview (fill + return
      // the filled fields + a screenshot + the detected submit target, WITHOUT clicking submit).
      // There is no env var / default / heuristic that flips dry-run → live; the orchestrator's
      // gate reads ONLY confirm === true.
      description:
        "Execute a web application/form on a creator's behalf. ⚠️ SAFETY: by DEFAULT this is a " +
        "DRY-RUN — it fills the form from the profile and returns a preview (filled fields + a " +
        "screenshot + the detected submit control), and DOES NOT SUBMIT. The real, irreversible " +
        "submit fires ONLY when you pass confirm:true explicitly on this call; there is no other " +
        "way to trigger it. Given a target form `url` and a `profile` ({ fields: {name,email,…}, " +
        "answers?: [{question,answer}] }), it opens the page (optionally with the creator's authed " +
        "`storageState`), fills common fields deterministically (plus the agent for the long tail), " +
        "and returns either the dry-run preview ({ mode:'dry-run', plan, screenshot }) or, with " +
        "confirm:true, the submission result ({ mode:'submitted', plan, result }). `backend` " +
        "('playwright'|'puppeteer'), `headless`, and `driver` ('dom'|'vision') select the engine.",
      inputSchema: {
        url: egressUrl(),
        // The creator profile. `fields` is the keyed identity/contact map the field-map matches
        // against form labels; `answers` is free-form Q→A the long-tail agent can draw on.
        profile: z.object({
          fields: z.record(z.string(), z.string()),
          answers: z
            .array(z.object({ question: z.string(), answer: z.string() }))
            .optional(),
        }),
        // Per-application extra context/instructions handed to the long-tail agent.
        context: z.string().optional(),
        // ‼️ THE GATE. Defaults to false (dry-run). confirm:true is the ONLY way a real submit
        // fires. Advertised as optional + defaulting false so a caller that omits it is safe.
        confirm: z.boolean().optional(),
        // Engine selection, parity with the other tools. Omitted => playwright, headless, dom.
        backend: backendSchema,
        headless: headlessSchema,
        driver: z.enum(["dom", "vision"]).optional(),
        // Authed session for logged-in application portals (encrypted session store shape).
        storageState: z.record(z.string(), z.unknown()).optional(),
        // Bound the long-tail agent work (and, for vision, model spend).
        maxSteps: z.number().optional(),
        maxUsd: z.number().optional(),
        // A confirmed submit runs once per key. Without one, the key is derived from the
        // application itself (url, profile, context, session), as action scripts derive theirs.
        idempotencyKey: z.string().min(1).max(200).optional(),
      },
    },
    async ({ url, profile, context, confirm, backend, headless, driver, storageState, maxSteps, maxUsd, idempotencyKey }) => {
      if (isLinkedInUrl(url)) return { isError: true, content: [{ type: "text" as const, text: LINKEDIN_PROFILE_REQUIRED }] };
      assertNoLinkedInStorageState(storageState);
      // Validate the url up front (parity with hypercrawl_agent) so a bad URL is a clean error
      // rather than a browser-open failure deep in the orchestrator.
      try {
        // eslint-disable-next-line no-new
        new URL(url);
      } catch {
        return { isError: true, content: [{ type: "text" as const, text: `Invalid url: ${url}` }] };
      }

      // `confirm` is threaded through VERBATIM by buildApplyConfig (inside runApplyWithBudget) —
      // the gate that honors it lives in the orchestrator core, never here.
      const submit = async () => {
        try {
          const payload = await runApplyWithBudget(deps, {
          url,
          profile: profile as CreatorProfile,
          context,
          confirm,
          backend,
          headless,
          driver,
          storageState,
            maxSteps,
            maxUsd,
          });
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
        } catch (error) {
          if (isQuotaExceeded(error)) return quotaToolResult(error);
          throw error;
        }
      };
      if (confirm !== true) return submit();
      // A confirmed submit runs once per key (derived when none is given), shared with REST POST /apply.
      try {
        const r = await applyConfirmedOnce(deps, {
          url, profile: profile as CreatorProfile, context, confirm, backend, headless, driver, storageState, maxSteps, maxUsd,
        }, { tenantId: currentTenantId() ?? deps.tenantId ?? "", ...(idempotencyKey ? { idempotencyKey } : {}) });
        if (r.ok) return { content: [{ type: "text" as const, text: JSON.stringify(r.payload, null, 2) }] };
        return { isError: true, content: [{ type: "text" as const, text: confirmedApplyRefusal("hypercrawl_apply", r, idempotencyKey !== undefined) }] };
      } catch (error) {
        if (isQuotaExceeded(error)) return quotaToolResult(error);
        throw error;
      }
    },
  );

  // P7.3 action scripts in an open session (hypercrawl_act action=script).
  const scriptReceipts = deps.scriptIdempotencyStore ?? defaultScriptReceiptStore(process.env);
  // Authored scripts: Postgres whenever a database is configured, so a restart does not re-author.
  const scriptCatalog = deps.scriptCatalog ?? defaultScriptCatalog(process.env, () => deps.tenantId);
  registerScriptTools(server, browserSessions, () => deps.tenantId, {
    ...(scriptCatalog ? { catalog: scriptCatalog } : {}),
    ...(scriptReceipts ? { idempotencyStore: scriptReceipts } : {}),
    // With a database the caps read the receipts table, so restarts and replicas share them.
    ...(!deps.scriptIdempotencyStore && scriptReceipts ? { actionHistory: pgActionHistory(pgTenantRunner) } : {}),
  });

  applyToolsets(server, toolCatalog, deps.toolsets ?? process.env.HYPERCRAWL_TOOLSETS);
  compactToolList(server);
  return server;
}

export { trackExtensionRequest } from "./extension-metrics.js";
export { handleRest, createRestFacade, type RestFacadeDeps, type RestRequest, type RestResponse } from "./rest-facade.js";
export { egressRefusal, egressUrl } from "./egress-url.js";
export { buildRestFacadeDeps, buildHealthReporter, probeSearxng, REST_OPENAPI_SPEC } from "./rest-wiring.js";
export { runWithTenant, currentTenant } from "./tenant-context.js";
export { toolScope, routeToolCall, TOOL_SCOPES, type ToolScope } from "./toolsets.js";
export { buildProfileCrawler, type ProfileCrawler } from "./profile-crawl.js";
export { createSiteProfiles } from "./site-seed.js";
export { createProfileCleanup } from "./profile-cleanup.js";
export { siteProfileRoot } from "./site-profiles.js";
export { createLinkedInVmProfiles } from "./guided-login.js";
export { linkedInProfileRoot } from "./linkedin-vm-profile.js";
export { publicGenerateInput } from "./public-generate.js";

export { buildRunStores, buildRunSeams, buildPageDatasets, startRunWorkers } from "./run-wiring.js";
export type { RunStores, RunWorkers, RunWorkerIntervals } from "./run-wiring.js";

export { buildRunHandlers } from "./run-handlers.js";

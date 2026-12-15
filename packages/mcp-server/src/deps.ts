import { buildLinkedInReader } from "./linkedin-vm-read.js";
import { isLinkedInUrl } from "@hypercrawl/core";
/**
 * buildServerDeps — the single source of the MCP server's default wiring.
 *
 * Both entrypoints that stand up a HyperCrawl MCP server — the `hypercrawl serve`
 * CLI and the published `hypercrawl-mcp` bin — need the same base ServerDeps:
 * a registry opened at the configured dataDir, a rendered-HTML fetcher, and a
 * generate() that's wired only when an Anthropic key is present. This factory
 * builds that base once so the two callers don't drift; each may override any
 * field (e.g. `serve` swaps in a GCP-session-seeded fetchHtml + a bridge-backed
 * getCookies). runAgent defaults inside createServer when omitted.
 */

import { Registry, AccountStore } from "@hypercrawl/registry";
import {
  fetchRenderedHtml,
  fetchRenderedSnapshot,
  fetchStaticSnapshot,
  type RenderedSnapshot,
  withDocumentRouting,
  isIpRoyalPaused,
  requiresIpRoyalProxy,
  crawlThrottleFromEnv,
  fetchFirstEnabled,
  envProxyPoolUrls,
  DEFAULT_CRAWL_DELAY_MS,
  RobotsDelayCache,
  robotsTextFetchFromEnv,
  type RobotsTextFetch,
  fetchWithEscalation,
  crawlBudgetMs,
  pageBudgetMs,
  looksBlocked,
  solverFromEnv,
  unblockerFetch as runUnblocker,
  cacheFromEnv,
  extractCacheFromEnv,
  type ResponseCache,
} from "@hypercrawl/core";
import { platformFetchHtml, resolveProviderByUrl, xProvider } from "@hypercrawl/platforms";
import {
  buildBrowserCapture,
  buildBrowserCaptureAll,
  buildBrowserRenderHtml,
} from "./browser-capture.js";
import { buildAccountCaptures } from "./account-capture.js";
import { llmEnabled } from "@hypercrawl/shared";
import { loadLlmRungs } from "./llm-gate.js";
import type { ServerDeps } from "./index.js";
import { currentTenant } from "./tenant-context.js";
import { makePlainFetch } from "./plain-fetch.js";
import { buildReadRouting, ladderOverrides, staysOnRoutedRead, X_PAGE_REFUSED } from "./read-route.js";
import { residentialGateFromEnv } from "./proxy-route.js";

type Env = Record<string, string | undefined>;

export interface BuildServerDepsOptions {
  /** Version string the server reports (caller owns its own source of truth). */
  version: string;
  /** Override the complete fetch pipeline (tests and callers supplying their own recovery). */
  fetchHtml?: ServerDeps["fetchHtml"];
  /** Session-aware browser fetch used inside the normal recovery pipeline. */
  renderHtml?: typeof fetchRenderedHtml;
  /**
   * The render behind snapshot reads' ladder (HYPERCRAWL_SNAPSHOT; tests). Default: core
   * fetchRenderedSnapshot (the same backend, stealth context and proxy admission as renderHtml).
   */
  renderSnapshot?: typeof fetchRenderedSnapshot;
  /** A snapshot from HTML fetched without a browser (tests). Default: core fetchStaticSnapshot. */
  snapshotFromHtml?: ServerDeps["snapshotFromHtml"];
  resolveStorageState?: ServerDeps["resolveStorageState"];
  /** Override how robots.txt is fetched for Crawl-delay (tests). Defaults to a plain HTTP GET. */
  robotsFetch?: RobotsTextFetch;
  /** Override the registry (e.g. one bound to an ephemeral Postgres in tests). */
  registry?: Registry;
  /**
   * Tenant the server operates on. Defaults to HYPERCRAWL_TENANT_ID || 'local'.
   * P0: process-wide. TODO P1 — derive per-request from the authed context.
   */
  tenantId?: string;
  /** Override the tool generator. */
  generate?: ServerDeps["generate"];
  /** Provide a cookie source (the published server omits this; `serve` wires a bridge). */
  getCookies?: ServerDeps["getCookies"];
  authSave?: ServerDeps["authSave"];
  authList?: ServerDeps["authList"];
  authLoad?: ServerDeps["authLoad"];
  authImport?: ServerDeps["authImport"];
  authDelete?: ServerDeps["authDelete"];
  authMarkProfile?: ServerDeps["authMarkProfile"];
  accountSave?: ServerDeps["accountSave"];
  enrollPoolAccount?: ServerDeps["enrollPoolAccount"];
  accountRemove?: ServerDeps["accountRemove"];
  accountList?: ServerDeps["accountList"];
  accountVerify?: ServerDeps["accountVerify"];
  authMarkFailed?: ServerDeps["authMarkFailed"];
  verifySession?: ServerDeps["verifySession"];
  doctor?: ServerDeps["doctor"];
  /** Inject a runAgent (tests); omitted -> createServer's real default. */
  runAgent?: ServerDeps["runAgent"];
  /** Override the API-replay response cache (tests). Defaults to cacheFromEnv. */
  responseCache?: ResponseCache;
  /** Override the extract-result cache (tests). Defaults to extractCacheFromEnv. */
  extractCache?: ResponseCache;
}

/** Build the base ServerDeps, applying any caller overrides. */
export function buildServerDeps(env: Env, opts: BuildServerDepsOptions): ServerDeps {
  // Registry now lives on Postgres; the default Registry() lazily binds the
  // service db (DATABASE_URL is only required when the registry is actually
  // touched, not at construction).
  const registry = opts.registry ?? new Registry();
  // P1: tenant is resolved per-request. The process default (injected override,
  // HYPERCRAWL_TENANT_ID, or "local") applies whenever no request context is
  // active; a surface that authenticates a caller (the REST façade) resolves the
  // tenant from its API key and runs the handler inside runWithTenant, and the
  // `tenantId` getter below reads that first. `tenantId` is a GETTER, not a
  // frozen string, so every read (including inside the acquire runner) reflects
  // the current request — see createServer's Object.create for the one spread
  // site that must preserve it.
  const defaultTenant = opts.tenantId || env.HYPERCRAWL_TENANT_ID || "local";

  // LinkedIn uses the current-profile Collector before this ladder. Other sites
  // use a per-domain specialist, then direct -> residential proxy (HYPERCRAWL_RESIDENTIAL_PROXY) ->
  // general managed unblocker (HYPERCRAWL_UNBLOCKER_*), each tried only when the prior
  // result looks blocked. Every new tier is inert without its credential, so the
  // common case is unchanged. An injected fetchHtml (tests) is used verbatim.
  const unblockerProvider = env.HYPERCRAWL_UNBLOCKER_PROVIDER;
  const unblockerApiKey = env.HYPERCRAWL_UNBLOCKER_API_KEY ?? env.UNBLOCKER_API_KEY;
  const unblockerEndpoint = env.HYPERCRAWL_UNBLOCKER_ENDPOINT;
  const unblockerZone = env.HYPERCRAWL_UNBLOCKER_ZONE;
  // Path-B native capture seam (puppeteer-stealth browser through a residential
  // proxy). Undefined when no proxy is configured, so native providers stay inert.
  // When a DB is configured, the ban-heavy platforms (IG/X/FB — proven to
  // login-wall anonymous browsers) route through the AccountPool: the account-aware
  // capture picks a healthy pooled session, drives it, and writes the health
  // transition back, falling through to the anonymous capture when no account applies.
  const collectorRead = buildLinkedInReader(env, () => currentTenant() ?? defaultTenant);
  const anonCapture = buildBrowserCapture(env);
  const anonCaptureAll = buildBrowserCaptureAll(env);
  const anonRenderHtml = buildBrowserRenderHtml(env);
  const accountCaptures = env.DATABASE_URL
    ? buildAccountCaptures(
        { env, store: new AccountStore(), tenantId: () => currentTenant() ?? defaultTenant },
        { capture: anonCapture, captureAll: anonCaptureAll, renderHtml: anonRenderHtml },
      )
    : undefined;
  const browserCapture = accountCaptures?.browserCapture ?? anonCapture;
  const browserCaptureAll = accountCaptures?.browserCaptureAll ?? anonCaptureAll;
  const regularRender = accountCaptures?.browserRenderHtml ?? anonRenderHtml;
  const browserRenderHtml = async (url: string) => isLinkedInUrl(url)
    ? (await collectorRead(url)).html : regularRender ? regularRender(url) : null;
  const readRouting = buildReadRouting(env, () => currentTenant() ?? defaultTenant);
  // JEV decides whether a blocked page gets the metered IPRoyal retry or stays on
  // regular routing. Absent without JEV_OPENROUTER_API_KEY (the ladder then always
  // retries through residential, as before).
  const residentialRouter = residentialGateFromEnv(env, () => currentTenant() ?? defaultTenant);
  // One escalation pass, exposed two ways. `fetchPage` keeps the escalation verdict
  // (blocked / which tier answered); `fetchHtml` is the lossy convenience wrapper the
  // rest of the server already uses. Callers that must distinguish "the engine blocked
  // us" from "there is genuinely nothing here" — search above all — need the verdict:
  // discarding it turns a captcha interstitial into an empty-but-successful result.
  // The captcha rung is wired only when a solver key is configured. Without a key
  // solverFromEnv returns null, so the rung stays absent and the waterfall is
  // unchanged (no wasted work, no accidental paid solves). When present, a blocked
  // page carrying a solvable captcha widget is re-fetched with solving enabled.
  const captchaSolverConfigured = solverFromEnv(env) !== null;
  // PDF/Office URLs are fetched and extracted instead of rendered (core/documents).
  const renderHtml = withDocumentRouting(opts.renderHtml ?? fetchRenderedHtml, { env });
  // One throttle for the whole server. Every request the fetch pipeline sends waits on
  // it: the direct fetch and each escalation rung inside fetchWithEscalation, and the
  // injected fetch below. Callers such as the site crawl do not wait again. The rungs
  // must share per-host state, or four rungs each "wait" against an empty map and none
  // of them actually waits.
  // Polite by default. Shipping this off unless a deployment remembers an env var
  // would leave the crawler able to hammer one host. HYPERCRAWL_CRAWL_DELAY_MS=0
  // turns HyperCrawl's own delay off.
  // Each host is spaced by the longer of that delay and the site's robots.txt
  // Crawl-delay, looked up once per origin per hour and capped at 60 seconds.
  const robotsDelays = new RobotsDelayCache({
    fetchText: opts.robotsFetch ?? robotsTextFetchFromEnv(env),
  });
  const escalationThrottle = crawlThrottleFromEnv(
    env,
    undefined,
    DEFAULT_CRAWL_DELAY_MS,
    (u) => robotsDelays.delayMs(u),
  );
  // What a blocked lean IPRoyal load taught us about a host:
  // "full" (6 hours): the full reload worked (Zillow once, 2026-11-27), so load in full.
  // "lean" (1 hour): the full reload was blocked too (Zillow on most exits), so the
  // filter was not the cause and a second paid load would be wasted; load lean, no
  // retry. That verdict came from one exit, so it expires sooner and the next blocked
  // lean load gets one full retry again on whatever exit it has then.
  type HostLoadMode = "full" | "lean";
  const hostLoadModes = new Map<string, { mode: HostLoadMode; until: number }>();
  const HOST_LOAD_MODE_TTL_MS: Record<HostLoadMode, number> = {
    full: 6 * 60 * 60 * 1000,
    lean: 60 * 60 * 1000,
  };
  const hostLoadMode = (host: string): HostLoadMode | undefined => {
    const entry = hostLoadModes.get(host);
    if (!entry) return undefined;
    if (Date.now() < entry.until) return entry.mode;
    hostLoadModes.delete(host);
    return undefined;
  };
  const rememberHostLoadMode = (host: string, mode: HostLoadMode): void => {
    if (!host) return;
    // Concurrent reads of one host can both retry; a blocked retry that finishes
    // after a working one must not erase the "full" result that worked.
    if (mode === "lean" && hostLoadMode(host) === "full") return;
    if (!hostLoadModes.has(host) && hostLoadModes.size >= 500) {
      hostLoadModes.delete(hostLoadModes.keys().next().value!);
    }
    hostLoadModes.set(host, { mode, until: Date.now() + HOST_LOAD_MODE_TTL_MS[mode] });
  };
  // Render and keep the final document's HTTP status, so the ladder's block check sees
  // a 403/429/503 behind a normal-looking body. A renderHtml that never reports a
  // status (injected test fetchers) leaves it undefined: HTML-only judgement.
  const makeRenderWithStatus = (render: typeof renderHtml) => async (
    uu: string,
    ropts: Parameters<typeof renderHtml>[1],
  ): Promise<{ html: string; status?: number }> => {
    let status: number | undefined;
    const html = await render(uu, {
      ...ropts,
      onDocumentStatus: (s: number) => {
        status = s;
        ropts?.onDocumentStatus?.(s);
      },
    });
    return status === undefined ? { html } : { html, status };
  };
  const makeEscalatePage = (render: typeof renderHtml): NonNullable<ServerDeps["fetchPage"]> => async (u, fopts) => {
    const renderWithStatus = makeRenderWithStatus(render);
    const routedOnly = staysOnRoutedRead(u, fopts);
    // Tell the JEV router how each fetch went, so its next decision for this host
    // can tell a slow page (direct usually works) from a block.
    let triedResidential = false;
    let r: Awaited<ReturnType<typeof fetchWithEscalation>>;
    try {
    r = await fetchWithEscalation(u, {
      ...ladderOverrides(u),
      // One deadline for every rung of this page (#230 AC5): without it direct +
      // residential + unblocker each spend their own full timeout in series.
      // null means this crawl set no page clock: each rung keeps its own
      // timeout. undefined uses the 55s ladder default (#230 AC5), capped by the
      // default page budget (HYPERCRAWL_PAGE_BUDGET_MS) when that is set.
      deadlineAt: fopts?.deadlineAt === null ? undefined : fopts?.deadlineAt ?? Date.now() + Math.min(crawlBudgetMs(env), pageBudgetMs(env) ?? Infinity),
      ...(escalationThrottle ? { throttle: escalationThrottle } : {}),
      ...(residentialRouter ? { residentialGate: residentialRouter.gate } : {}),
      onRungError: (rung, error) => {
        // A failing rung is otherwise indistinguishable from an absent one: a
        // wrong solver key makes every blocked page try, fail and fall through
        // in silence, so the rung is dead and nothing says so.
        console.warn(
          `[hypercrawl] escalation rung "${rung}" failed for ${u}: ` +
            (error instanceof Error ? error.message : String(error)),
        );
      },
      // Residential is a best-effort IP retry before the managed unblocker.
      // Cap its navigation so a hanging proxy exit cannot burn the whole Cloud
      // Run / MCP budget before Bright Data (or similar) gets a turn (#230).
      fetchHtml: async (uu, proxy, timeLeft) => {
        if (routedOnly) throw new Error(X_PAGE_REFUSED);
        if (!proxy) {
          return renderWithStatus(uu, timeLeft === undefined
            ? fopts
            : { ...fopts, timeoutMs: Math.min(fopts?.timeoutMs ?? 30_000, timeLeft) });
        }
        triedResidential = true;
        const proxied = {
          ...fopts,
          proxy,
          // SAIA-class SPAs need ~45s through IProyal before readable copy
          // appears; 30s cut the residential rung off mid-navigation (#230).
          timeoutMs: Math.min(fopts?.timeoutMs ?? 55_000, 55_000, timeLeft ?? Infinity),
        };
        // Metered bytes: drop images, fonts, media and tracker hosts. A page whose
        // visuals the caller needs (actions drive it) loads in full.
        const host = hostOf(uu);
        const known = hostLoadMode(host);
        if (fopts?.actions?.length || known === "full") return renderWithStatus(uu, proxied);
        const lean = await renderWithStatus(uu, { ...proxied, leanLoad: true });
        // A filter can break a challenge that needs a blocked request. Retry once
        // unfiltered when the lean page still looks blocked, unless this host's
        // last retry was blocked too, and remember what the retry showed.
        if (!looksBlocked(lean.html, lean.status) || known === "lean") return lean;
        const full = await renderWithStatus(uu, proxied);
        rememberHostLoadMode(host, looksBlocked(full.html, full.status) ? "lean" : "full");
        return full;
      },
      env,
      // Wired only for a domain a platform provider handles. For any other domain the
      // specialist returns null without a request, and its paced rung would still take
      // a throttle slot, doubling the spacing of every ordinary page.
      ...(resolveProviderByUrl(u) && (routedOnly || !xProvider.matches(u))
        ? {
            specialistFetch: (uu: string) =>
              platformFetchHtml(uu, {
                ...(browserCapture ? { browserCapture } : {}),
                ...(browserCaptureAll ? { browserCaptureAll } : {}),
                browserRenderHtml,
                ...readRouting,
              }),
          }
        : {}),
      // When IPRoyal is paused, ordinary hosts may still use the managed
      // unblocker. Instagram / X / Reddit / LinkedIn stay refused — a Bright
      // Data page is not a substitute for their residential / signed-in path.
      unblockerFetch: async (uu, timeLeft) =>
        routedOnly || (isIpRoyalPaused(env) && requiresIpRoyalProxy(uu))
          ? null
          : runUnblocker(uu, {
              provider: unblockerProvider,
              apiKey: unblockerApiKey,
              endpoint: unblockerEndpoint,
              zone: unblockerZone,
              ...(timeLeft !== undefined ? { timeoutMs: timeLeft } : {}),
              // The unblocker never throws, so without this a dead provider
              // (bad zone, 502s, timeouts) is indistinguishable from an absent one.
              onError: (error) =>
                console.warn(`[hypercrawl] escalation rung "unblocker" failed for ${uu}: ${error.message}`),
            }),
      ...(captchaSolverConfigured
        ? {
            // No .catch here: fetchWithEscalation's rung wrapper reports the
            // failure through onRungError and then falls through, so a dead
            // solver is visible instead of silent.
            captchaFetch: (uu: string, timeLeft?: number) =>
              isIpRoyalPaused(env) && requiresIpRoyalProxy(uu)
                ? Promise.resolve(null)
                : renderWithStatus(uu, {
                    ...fopts,
                    solveCaptcha: true,
                    ...(timeLeft !== undefined ? { timeoutMs: Math.min(fopts?.timeoutMs ?? 30_000, timeLeft) } : {}),
                  }),
          }
        : {}),
    });
    } catch (error) {
      residentialRouter?.record({ url: u, blocked: true, triedResidential });
      throw error;
    }
    residentialRouter?.record({ url: u, ...(r.via ? { via: r.via } : {}), blocked: r.blocked, triedResidential });
    return { html: r.html, blocked: r.blocked, ...(r.via ? { via: r.via } : {}), ...(r.status !== undefined ? { status: r.status } : {}) };
  };
  const escalatePage = makeEscalatePage(renderHtml);

  // Snapshot reads (HYPERCRAWL_SNAPSHOT) climb the same ladder: every render rung captures
  // the page's aria tree with its HTML, and the snapshot is the winning rung's own tree. A
  // rung without a browser (unblocker, a platform specialist) returns HTML only; its
  // snapshot is taken from that HTML. Not wired when the fetch pipeline is injected.
  const renderSnapshot = opts.renderSnapshot ?? fetchRenderedSnapshot;
  const snapshotFromHtml: NonNullable<ServerDeps["snapshotFromHtml"]> = opts.snapshotFromHtml ??
    ((uu, html, o) => fetchStaticSnapshot(uu, html, o?.styles === false ? { styles: false } : {}));
  const fetchSnapshot: NonNullable<ServerDeps["fetchSnapshot"]> = async (u, o) => {
    const rendered = new Map<string, RenderedSnapshot>();
    const ladder = makeEscalatePage(async (uu, ropts) => {
      const r = await renderSnapshot(uu, ropts);
      rendered.set(r.html, r);
      return r.html;
    });
    const page = await ladder(u, {
      ...(o.waitUntil ? { waitUntil: o.waitUntil } : {}),
      ...(o.headless !== undefined ? { headless: o.headless } : {}),
      ...(o.deadlineAt !== undefined ? { deadlineAt: o.deadlineAt } : {}),
    });
    // The ladder's document status and blocked verdict (F1 page state) travel with the snapshot.
    const status = { ...(page.status !== undefined ? { status: page.status } : {}), blocked: page.blocked };
    const own = rendered.get(page.html);
    if (own) return { html: own.html, finalUrl: own.finalUrl, aria: own.aria, title: own.title, ...status };
    const s = await snapshotFromHtml(u, page.html);
    return { html: page.html, finalUrl: u, aria: s.aria, title: s.title, ...status };
  };

  // An injected fetchHtml (tests, session-seeded fetchers) replaces the ladder, and must
  // also back fetchPage so the two never disagree about what a given URL returns. The
  // injected path has no escalation ladder to report, so its verdict comes from the same
  // block heuristic the ladder itself gates on. It waits on the same throttle, since
  // the ladder's own pacing does not run on this path.
  const injected = opts.fetchHtml;
  const pacedInjected: ServerDeps["fetchHtml"] | undefined = injected
    ? async (u, fopts) => {
        if (escalationThrottle) await escalationThrottle.wait(u);
        return injected(u, fopts);
      }
    : undefined;
  const regularFetchPage: NonNullable<ServerDeps["fetchPage"]> = pacedInjected
    ? async (u, fopts) => {
        const html = await pacedInjected(u, fopts);
        return { html, blocked: looksBlocked(html), via: "direct" as const };
      }
    : escalatePage;
  const fetchPage: NonNullable<ServerDeps["fetchPage"]> = async (u, fopts) => {
    if (isLinkedInUrl(u)) {
      if (fopts?.actions?.length) throw new Error("LinkedIn Collector supports page reads only; browser actions are disabled.");
      const page = await collectorRead(u);
      return { html: page.html, blocked: false, via: page.source };
    }
    return regularFetchPage(u, fopts);
  };
  const fetchHtml: ServerDeps["fetchHtml"] = async (u, fopts) => (await fetchPage(u, fopts)).html;

  // Template generation is an LLM rung: wired only when HYPERCRAWL_LLM=1 and a
  // backend is configured (Anthropic by default; Hermes/auto only with HERMES_LLM_URL;
  // cursor). Keep the "wire generate only when a client exists" contract — the client
  // is resolved by the lazily loaded LLM module on first use.
  const generate: ServerDeps["generate"] | undefined =
    opts.generate ?? (llmEnabled(env) && toolgenConfigured(env) ? lazyGenerate(env) : undefined);
  const responseCache = opts.responseCache ?? cacheFromEnv(env);
  const extractCache = opts.extractCache ?? extractCacheFromEnv(env);

  return {
    fetchHtml,
    fetchPage,
    ...(!opts.fetchHtml ? { fetchSnapshot, snapshotFromHtml } : {}),
    collectorRead,
    ...(escalationThrottle ? { crawlThrottle: escalationThrottle } : {}),
    // Fetch first (hypercrawl_crawl): a plain GET under the egress policy and the same throttle.
    // Not wired when the whole fetch pipeline is injected (tests, callers with their own recovery),
    // when an egress proxy is configured (the deployment hides its own address; the render path
    // routes through it), or when HYPERCRAWL_FETCH_FIRST turns it off.
    ...(!opts.fetchHtml && fetchFirstEnabled(env) && !env.HYPERCRAWL_PROXY?.trim() && envProxyPoolUrls(env).length === 0
      ? { fetchPlain: makePlainFetch({ ...(escalationThrottle ? { throttle: escalationThrottle } : {}) }) }
      : {}),
    registry,
    responseCache,
    extractCache,
    // Exposed so a non-MCP surface (the REST façade) can serve a walled
    // platform without building a second browser stack. Spread-conditional
    // because each is undefined when no proxy is configured.
    ...(browserCapture ? { browserCapture } : {}),
    ...(browserCaptureAll ? { browserCaptureAll } : {}),
    browserRenderHtml,
    readRouting,
    // Live getter: resolves the current request's tenant, else the process
    // default. Reading deps.tenantId in a handler running inside runWithTenant
    // yields that request's tenant.
    get tenantId() {
      return currentTenant() ?? defaultTenant;
    },
    version: opts.version,
    ...(generate ? { generate } : {}),
    ...(opts.getCookies ? { getCookies: opts.getCookies } : {}),
    ...(opts.authSave ? { authSave: opts.authSave } : {}),
    ...(opts.resolveStorageState ? { resolveStorageState: opts.resolveStorageState } : {}),
    ...(opts.authList ? { authList: opts.authList } : {}),
    ...(opts.authLoad ? { authLoad: opts.authLoad } : {}),
    ...(opts.authImport ? { authImport: opts.authImport } : {}),
    ...(opts.authDelete ? { authDelete: opts.authDelete } : {}),
    ...(opts.authMarkProfile ? { authMarkProfile: opts.authMarkProfile } : {}),
    ...(opts.accountSave ? { accountSave: opts.accountSave } : {}),
    ...(opts.enrollPoolAccount ? { enrollPoolAccount: opts.enrollPoolAccount } : {}),
    ...(opts.accountRemove ? { accountRemove: opts.accountRemove } : {}),
    ...(opts.accountList ? { accountList: opts.accountList } : {}),
    ...(opts.accountVerify ? { accountVerify: opts.accountVerify } : {}),
    ...(opts.authMarkFailed ? { authMarkFailed: opts.authMarkFailed } : {}),
    ...(opts.verifySession ? { verifySession: opts.verifySession } : {}),
    ...(opts.doctor ? { doctor: opts.doctor } : {}),
    ...(opts.runAgent ? { runAgent: opts.runAgent } : {}),
  };
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Mirrors resolveToolgenClient's "is any backend configured" decision without
 * loading @hypercrawl/toolgen (llm-rungs.test.ts checks the two agree).
 */
export function toolgenConfigured(env: Env): boolean {
  const provider = env.HYPERCRAWL_LLM_PROVIDER;
  if (provider === "cursor") return true;
  if ((provider === "hermes" || provider === "auto") && env.HERMES_LLM_URL) return true;
  return Boolean(env.ANTHROPIC_API_KEY);
}

function lazyGenerate(env: Env): NonNullable<ServerDeps["generate"]> {
  let gen: ReturnType<NonNullable<Awaited<ReturnType<typeof loadLlmRungs>>>["createGenerate"]> | undefined;
  return async (input) => {
    gen ??= (await loadLlmRungs(env)!).createGenerate(env);
    if (!gen) throw new Error("Tool generation is not configured");
    return gen(input);
  };
}

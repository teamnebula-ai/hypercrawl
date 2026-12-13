/**
 * Block-triggered residential escalation.
 *
 * Most front ends load fine from a direct (datacenter) IP, so routing everything
 * through pay-per-GB residential is wasteful. Instead: fetch direct first, then retry
 * once through a residential proxy when the response is blocked or the direct browser
 * navigation fails. This keeps residential bandwidth spent on the hard tail while the
 * common case stays free and fast.
 *
 * The residential proxy is just an HTTP-proxy URL (vendor-agnostic) — e.g. Apify
 * residential `http://groups-RESIDENTIAL,country-US:<pw>@proxy.apify.com:8000`, set via
 * the `residentialProxy` option or the `HYPERCRAWL_RESIDENTIAL_PROXY` env. Note: a
 * residential IP defeats IP-reputation blocks, but NOT deep anti-bot (TLS/behavioral/
 * JS-challenge) sites like IMDb — those need a managed unblocker, a separate concern.
 */

import { admitMeteredProxy, requiresResidentialProxy } from "./metered-proxy-admission.js";
import { runWithProxyWorkload, setProxyReason } from "./proxy-usage.js";
import { detectCaptcha } from "./captcha.js";
import { load } from "cheerio";

/** Anti-bot challenge phrases/markers seen in block/interstitial pages (lowercased). */
const BLOCK_MARKERS = [
  "just a moment", // Cloudflare interstitial title
  "enable javascript and cookies", // Cloudflare
  "checking your browser", // Cloudflare (legacy)
  // Cloudflare challenge paths — NOT `/cdn-cgi/challenge-platform/scripts/jsd/`,
  // which Bot Management injects into ordinary successful pages (Graco / #230).
  "/cdn-cgi/challenge-platform/h/",
  "/cdn-cgi/challenge-platform/orchestrate/",
  "cf-browser-verification",
  "cf-challenge-running",
  "pardon our interruption", // PerimeterX / HUMAN
  "px-captcha", // PerimeterX
  "access denied", // Akamai
  "you don't have permission to access", // Akamai
  "request unsuccessful. incapsula", // Imperva/Incapsula
  "datadome", // DataDome
  "gokuprops", // AWS WAF challenge SDK
  "awswafcookie", // AWS WAF challenge
  "captcha",
  "are you a human",
  "enable js and cookies",
  "enable javascript to continue",
  "authwall", // LinkedIn / generic auth wall (high-signal, profile-specialist domain)
];

/**
 * Heuristic: does this response look like an anti-bot block rather than real content?
 * True when the status is a blocking code (403/429/503), the body carries a known
 * challenge marker, or the body is a tiny contentless stub (no heading and no embedded
 * structured data — the shape of a challenge page like IMDb's ~2KB stub).
 */
import { shouldBypassProxy } from "./proxy.js";

/**
 * True when the body is specifically an Akamai/edge "Access Denied" refusal
 * (not a generic Cloudflare interstitial). Used to skip the residential rung
 * when a managed unblocker is configured — residential IPs almost never clear
 * these fortresses, and a full Chromium session through the metered proxy still bills
 * multi‑MB before Bright Data (markdown) gets a turn.
 */
export function isWafAccessDenied(html: string): boolean {
  const lower = html.toLowerCase();
  return (
    lower.includes("access denied") ||
    lower.includes("you don't have permission to access")
  );
}

/** The known challenge markers present in a page, for explaining a block to a router. */
export function blockMarkersIn(html: string): string[] {
  const lower = html.toLowerCase();
  return BLOCK_MARKERS.filter((m) => lower.includes(m));
}

export function looksBlocked(html: string, status?: number): boolean {
  if (status === 403 || status === 429 || status === 503) return true;

  const lower = html.toLowerCase();
  for (const m of BLOCK_MARKERS) {
    if (lower.includes(m)) return true;
  }

  // Empty-title SPA/chrome shells (Kennametal-class): tens of KB of markup with
  // `<title></title>` and almost no readable copy. Treating them as success
  // short-circuits residential + unblocker, then soft-404 EMPTY downstream (#230).
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const titleInner = titleMatch?.[1];
  if (titleInner !== undefined && html.length >= 5000) {
    const titleText = titleInner.replace(/\s+/g, " ").trim();
    if (titleText.length === 0) {
      const $ = load(html);
      $("script, style, template, noscript, [hidden], [aria-hidden='true']").remove();
      const readable = $("body").text().replace(/\s+/g, " ").trim();
      if (readable.length < 200) return true;
    }
  }

  // Short / mid chrome shells (SAIA-class ~3KB cookie walls, empty AEM shells):
  // no heading / article / hydration payload and almost no readable body text.
  // Threshold raised past 2500 so 3–8KB SPA stubs escalate instead of soft-404 EMPTY.
  if (html.length < 8000) {
    const hasContent =
      lower.includes("<h1") ||
      lower.includes("<article") ||
      lower.includes("__next_data__") ||
      lower.includes("application/ld+json") ||
      lower.includes("__nuxt__") ||
      lower.includes("__apollo_state__");
    if (!hasContent) {
      const $ = load(html);
      $("script, style, template, noscript, [hidden], [aria-hidden='true']").remove();
      const readable = $("body").text().replace(/\s+/g, " ").trim();
      // Small informational pages need not have a heading. A substantial visible
      // paragraph is content; empty markup and short "please wait" stubs are not.
      const readableParagraph = $("body p").toArray().some((p) =>
        $(p).text().replace(/\s+/g, " ").trim().length >= 80,
      );
      if (!readableParagraph && readable.length < 150) return true;
    }
  }
  return false;
}

export interface EscalateDeps {
  /**
   * Fetch rendered HTML, optionally through the given proxy URL. `timeoutMs` is the
   * time left before the ladder's deadline (absent when no deadline is set); an
   * implementation should cap its own navigation to it.
   */
  fetchHtml: (url: string, proxy?: string, timeoutMs?: number) => Promise<string>;
  /** Residential proxy URL to escalate to. Defaults to HYPERCRAWL_RESIDENTIAL_PROXY env. */
  residentialProxy?: string;
  /** Environment lookup (injectable for tests). */
  env?: NodeJS.ProcessEnv;
  /**
   * Re-fetch with visible-CAPTCHA solving enabled (drives a browser page,
   * detects the widget, and injects a solved token). Returns HTML, or null when
   * unavailable (no solver key configured, or the solve failed). Invoked ONLY
   * when the direct result is blocked AND carries a solvable captcha widget — so
   * the paid solver never fires on a plain IP-reputation or JS-challenge block.
   * Tried on the current IP before residential, since rotating the exit does not
   * remove a captcha widget. Omit to disable the rung.
   */
  captchaFetch?: (url: string, timeoutMs?: number) => Promise<string | null>;
  /**
   * Await politeness before EACH request the ladder sends: the direct fetch and every
   * escalation rung. The ladder can make up to four requests to the same host, and it
   * only runs past the direct fetch because that host just signalled it is unhappy,
   * so it is the case pacing exists for. Callers pass one shared throttle and do not
   * wait again before calling in, or each request would take two slots.
   */
  throttle?: { wait: (url: string) => Promise<void> };

  /**
   * Called when a rung throws. A failing rung is otherwise indistinguishable
   * from an absent one: a wrong solver key makes every blocked page try, fail,
   * and fall through silently, so the rung is dead and nothing says so.
   */
  onRungError?: (rung: EscalateVia, error: unknown) => void;
  /**
   * Tier-2 general managed unblocker. Returns HTML, or null when unavailable (no
   * provider/key configured, or the request failed). Tried after the residential
   * retry, before giving up. Omit to disable the tier.
   */
  unblockerFetch?: (url: string, timeoutMs?: number) => Promise<string | null>;
  /**
   * Decides whether a blocked page is worth the metered residential retry. Asked
   * only after the direct fetch failed or looked blocked, and only when a proxy is
   * configured. Return false to skip residential and go to the next tier. Hosts
   * that must stay on the residential exit (see requiresResidentialProxy) never ask.
   * A gate that throws keeps the residential retry, so a router outage cannot
   * take away a working tier. Omit to always retry through residential.
   */
  residentialGate?: (ctx: ResidentialGateContext) => Promise<boolean>;
  /**
   * Tier-3 per-domain specialist (e.g. LinkedIn -> Apify). Returns HTML, or null
   * when no specialist handles this domain or it's unavailable. When it returns
   * HTML it SHORT-CIRCUITS the browser entirely (those domains wall every direct
   * crawl). Omit to disable the tier.
   */
  specialistFetch?: (url: string) => Promise<string | null>;
  /**
   * Wall-clock deadline (epoch ms) for the WHOLE ladder. Without it each rung only
   * has its own timeout, so direct + residential + unblocker stack up past any
   * client's patience and the caller sees a bare hang (#230 AC5). With it, every
   * rung is told the time left and is cut off when the deadline passes; a rung that
   * would start with less than `minRungMs` left is skipped. When no tier returned
   * HTML by the deadline the ladder throws an EscalationTimeoutError naming the
   * rungs it tried and skipped.
   */
  deadlineAt?: number;
  /** Smallest time slice worth starting a rung with. Default 5000ms. */
  minRungMs?: number;
  /** Clock (injectable for tests). Default Date.now. */
  now?: () => number;
}

/** Default whole-ladder budget for one page: under the 60s ceiling #230 AC5 sets. */
export const DEFAULT_CRAWL_BUDGET_MS = 55_000;

/**
 * Shortest wait for a URL scrape. A client timeout under this fails pages that
 * load given a little more time, so it is raised. Matches Firecrawl's floor.
 */
export const MIN_URL_SCRAPE_TIMEOUT_MS = 45_000;

/**
 * Longest caller timeout we will run. Codex's current MCP tool timeout is
 * 300s; past that the client is gone and the VM is still working.
 */
export const MAX_URL_SCRAPE_TIMEOUT_MS = 300_000;

/** Per-page ladder budget from HYPERCRAWL_CRAWL_BUDGET_MS, else the default. */
export function crawlBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.HYPERCRAWL_CRAWL_BUDGET_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_CRAWL_BUDGET_MS;
}

/**
 * A caller timeout for one URL scrape.
 * `null` means the caller set none: the ladder keeps each rung's own timeout.
 * A positive integer below the floor is raised to the floor. A longer one is
 * kept, up to {@link MAX_URL_SCRAPE_TIMEOUT_MS}. Anything else is invalid.
 */
export function scrapeTimeoutMs(value: unknown): number | null | "invalid" {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return "invalid";
  return Math.min(MAX_URL_SCRAPE_TIMEOUT_MS, Math.max(value, MIN_URL_SCRAPE_TIMEOUT_MS));
}

/**
 * The ladder ran out of time before any tier returned HTML. The message says
 * "timeout" so classifyCrawlError maps it to the TIMEOUT envelope, and names
 * which rungs ran and which were skipped so the failure is attributable.
 */
export class EscalationTimeoutError extends Error {
  constructor(
    readonly budgetMs: number,
    readonly tried: EscalateVia[],
    readonly skipped: EscalateVia[],
    readonly lastError?: string,
  ) {
    super(
      `crawl timeout: ${budgetMs}ms page budget spent with no usable HTML ` +
        `(tried: ${tried.join(", ") || "none"}; skipped for time: ${skipped.join(", ") || "none"})` +
        (lastError ? `; last error: ${lastError}` : ""),
    );
    this.name = "EscalationTimeoutError";
  }
}

export interface ResidentialGateContext {
  url: string;
  /** The direct result, when the direct fetch returned HTML. */
  directHtml?: string;
  /** Why the direct fetch threw, when it did. */
  directError?: string;
  /** Whether a managed unblocker tier will run after residential. */
  unblockerAvailable: boolean;
}

/** Which tier produced the returned html. */
export type EscalateVia = "direct" | "captcha" | "residential" | "unblocker" | "specialist";

export interface EscalateResult {
  html: string;
  /** Whether any escalation beyond the direct fetch was used. */
  escalated: boolean;
  /** Whether the final result still looks blocked. */
  blocked: boolean;
  /** Which tier produced `html` (for logging/observability). */
  via?: EscalateVia;
  /** Rungs not attempted because the ladder deadline left too little time. */
  skipped?: EscalateVia[];
}

/**
 * Fetch a URL with tiered, block-triggered escalation:
 *
 *   Tier 3 (specialist) — if a per-domain specialist handles this URL, use it
 *     directly and skip the browser (those domains wall every self-hosted crawl).
 *   Tier 1 (direct)      — datacenter-IP fetch; the common, free, fast case.
 *   Tier 1.5 (residential) — on a block or direct navigation failure, retry ONCE
 *     through a residential proxy (defeats IP-reputation blocks and bad routes).
 *   Tier 2 (unblocker)   — still blocked: try the general managed unblocker
 *     (defeats TLS/behavioral/JS-challenge fortresses).
 *
 * Each tier returns as soon as it yields unblocked HTML. When all configured tiers
 * are exhausted the best (still-blocked) attempt is returned with blocked:true.
 */
export async function fetchWithEscalation(url: string, deps: EscalateDeps): Promise<EscalateResult> {
  const now = deps.now ?? Date.now;
  const minRungMs = deps.minRungMs ?? 5_000;
  const startedAt = now();
  const tried: EscalateVia[] = [];
  const skipped: EscalateVia[] = [];
  /** Time left before the ladder deadline, or undefined when there is none. */
  const remaining = (): number | undefined =>
    deps.deadlineAt === undefined ? undefined : Math.max(0, deps.deadlineAt - now());
  /** Whether a rung may start; records it as skipped when the deadline is too close. */
  const canRun = (name: EscalateVia): boolean => {
    const left = remaining();
    if (left === undefined || left >= minRungMs) return true;
    if (!skipped.includes(name)) skipped.push(name);
    return false;
  };
  /**
   * Pace, then run, cut off at the ladder deadline. The race does not stop the
   * losing work (each rung is also handed the time left and caps itself with it);
   * it guarantees the CALLER gets an answer by the deadline either way.
   */
  const timed = <T>(name: EscalateVia, run: (timeoutMs?: number) => Promise<T>): Promise<T> => {
    tried.push(name);
    const work = (async () => {
      if (deps.throttle) await deps.throttle.wait(url);
      return run(remaining());
    })();
    const left = remaining();
    if (left === undefined) return work;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cutoff = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${name} rung timeout: page budget reached after ${now() - startedAt}ms`)),
        left,
      );
    });
    // The losing promise may still settle later; swallow that so it is not unhandled.
    work.catch(() => {});
    return Promise.race([work, cutoff]).finally(() => clearTimeout(timer));
  };
  // Run a rung, reporting rather than swallowing a failure.
  const rung = async (name: EscalateVia, run: (timeoutMs?: number) => Promise<string | null>): Promise<string | null> => {
    if (!canRun(name)) return null;
    try {
      return await timed(name, run);
    } catch (error) {
      deps.onRungError?.(name, error);
      return null;
    }
  };
  const withSkipped = (r: EscalateResult): EscalateResult => (skipped.length ? { ...r, skipped: [...skipped] } : r);

  // Tier 3: specialist short-circuit (LinkedIn etc.) — no point trying the browser.
  if (deps.specialistFetch) {
    const viaSpecialist = await rung("specialist", () => deps.specialistFetch!(url));
    if (viaSpecialist) {
      return { html: viaSpecialist, escalated: true, blocked: false, via: "specialist" };
    }
  }

  // Tier 1: direct. A browser navigation failure is itself a reason to try the next
  // configured transport. Previously this exception escaped before residential or the
  // unblocker could run, so an intermittent page.goto timeout failed the whole crawl.
  let direct: string | undefined;
  let lastError: unknown;
  // Paced like every other rung, so every request this ladder sends to a host shares
  // one per-host schedule, including the site's own robots.txt Crawl-delay.
  if (canRun("direct")) {
    try {
      direct = await timed("direct", (t) => deps.fetchHtml(url, undefined, t));
    } catch (err) {
      lastError = err;
      deps.onRungError?.("direct", err);
    }
  }
  if (direct !== undefined && !looksBlocked(direct)) {
    return { html: direct, escalated: false, blocked: false, via: "direct" };
  }

  let best = direct ?? "";
  let hasResult = direct !== undefined;
  let escalated = false;
  let via: EscalateVia = "direct";

  // Tier 1.2: captcha rung. A rotated exit does not clear a visible captcha widget,
  // so when the block IS a solvable captcha, try solving it on the current IP before
  // spending residential bandwidth. Gated on detectCaptcha so the paid solver never
  // fires on a plain IP-reputation or JS-challenge block.
  if (direct !== undefined && deps.captchaFetch && detectCaptcha(direct)) {
    const viaCaptcha = await rung("captcha", (t) => deps.captchaFetch!(url, t));
    if (viaCaptcha) {
      escalated = true;
      via = "captcha";
      if (!looksBlocked(viaCaptcha)) {
        return { html: viaCaptcha, escalated: true, blocked: false, via: "captcha" };
      }
      best = viaCaptcha;
    }
  }

  // Tier 1.5: residential proxy retry.
  //
  // Skipped for hosts on the proxy bypass list. The residential vendor answers CONNECT
  // for .gov/.mil with 403, so this tier cannot reach them however many times it tries —
  // and trying is not free: it spends ~20-30s per attempt and reports a failure against
  // the exit, which walks the circuit-breaker through the whole pool and takes the
  // proxy down for the unrelated sites that do need it. Those hosts are reachable
  // directly, which the earlier direct tier already attempted.
  const env = deps.env ?? process.env;
  // Akamai-style "Access Denied" pages are TLS/bot fortresses. A residential IP
  // almost never clears them, but the retry still burns metered bandwidth
  // (full browser + assets, up to the residential timeout) before the managed
  // unblocker can run. When an unblocker is configured, skip straight to it —
  // Bright Data markdown is the tier that actually wins on those hosts (#230).
  // Empty SPA shells (Kennametal/SAIA) are NOT Access Denied: they still take
  // the residential rung, which is where the metered proxy does clear soft walls.
  // With a residentialGate configured, the gate makes this call instead: the
  // residential proxy is meant for bot protection, and Access Denied is bot protection.
  const skipResidentialForWaf =
    !deps.residentialGate &&
    Boolean(deps.unblockerFetch) && direct !== undefined && isWafAccessDenied(direct);
  const proxy = shouldBypassProxy(url, env) || skipResidentialForWaf
    ? undefined
    : (deps.residentialProxy ?? env.HYPERCRAWL_RESIDENTIAL_PROXY);
  // One workload scope per rung, so the gate's reason and the page meter belong to
  // this fetch alone ([hypercrawl:proxy-bytes]).
  // Checked before the gate too: no point asking the gate about a rung with no time to run.
  const residential = proxy && canRun("residential")
    ? await runWithProxyWorkload({ feature: "residential_rung", route: "residential" }, async () => {
      let useResidential = true;
      if (requiresResidentialProxy(url)) setProxyReason("required_social_host");
      else if (!deps.residentialGate) setProxyReason("no_gate");
      else {
        try {
          useResidential = await deps.residentialGate({
            url,
            ...(direct !== undefined ? { directHtml: direct } : {}),
            ...(direct === undefined && lastError !== undefined
              ? { directError: lastError instanceof Error ? lastError.message : String(lastError) }
              : {}),
            unblockerAvailable: Boolean(deps.unblockerFetch),
          });
        } catch (error) {
          deps.onRungError?.("residential", error);
          setProxyReason("gate_error");
          useResidential = true;
        }
      }
      if (!useResidential) return undefined;
      // Through `rung` like the others, so the retry is paced and a proxy timeout or
      // auth failure is reported before the ladder falls through to the unblocker.
      // The error is also kept as `lastError`, so a run where no tier returns HTML
      // still throws the most recent transport failure.
      return { html: await rung("residential", async (t) => {
        try {
          await admitMeteredProxy(proxy, env);
          return await deps.fetchHtml(url, proxy, t);
        } catch (err) {
          lastError = err;
          throw err;
        }
      }) };
    })
    : undefined;
  if (residential) {
    escalated = true;
    const viaResidential = residential.html;
    if (viaResidential !== null) {
      hasResult = true;
      via = "residential";
      if (!looksBlocked(viaResidential)) {
        return { html: viaResidential, escalated: true, blocked: false, via: "residential" };
      }
      best = viaResidential;
    }
  }

  // Tier 2: general managed unblocker — the most capable tier (defeats TLS/behavioral/
  // JS-challenge fortresses). A non-null result is a real attempt: return it when clean,
  // otherwise keep it as the best (still-blocked) attempt, mirroring the residential tier.
  // A richer-but-still-blocked unblocker page (e.g. a rendered page behind an interstitial
  // CAPTCHA) is a better "best" than the earlier direct/residential stub, and `escalated`/
  // `via` must reflect that the unblocker actually ran. `null` means the tier was
  // unavailable (no provider/key or a failed request) — leave the prior best untouched.
  if (deps.unblockerFetch) {
    const viaUnblocker = await rung("unblocker", (t) => deps.unblockerFetch!(url, t));
    if (viaUnblocker) {
      escalated = true;
      via = "unblocker";
      hasResult = true;
      if (!looksBlocked(viaUnblocker)) {
        return { html: viaUnblocker, escalated: true, blocked: false, via: "unblocker" };
      }
      best = viaUnblocker;
    }
  }

  // Preserve the old failure contract when every configured transport failed to
  // return HTML. Callers still receive the underlying navigation/network exception.
  if (!hasResult) {
    // Out of time rather than out of tiers: say so, with what ran and what did not.
    const hitDeadline = deps.deadlineAt !== undefined && (skipped.length > 0 || remaining() === 0);
    if (hitDeadline) {
      const last = lastError instanceof Error ? lastError.message : lastError === undefined ? undefined : String(lastError);
      throw new EscalationTimeoutError(deps.deadlineAt! - startedAt, tried, skipped, last);
    }
    if (lastError !== undefined) throw lastError;
    throw new Error("all configured fetch tiers failed");
  }

  // Exhausted every configured tier (or the time for them) — return the best
  // (still-blocked) attempt.
  return withSkipped({ html: best, escalated, blocked: true, via });
}

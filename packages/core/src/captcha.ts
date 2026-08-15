/**
 * Visible-CAPTCHA handling — the one anti-bot tier that can't be solved in-browser for
 * free (unlike the AWS WAF / Cloudflare JS challenges, which a real browser self-solves).
 * A visible puzzle (reCAPTCHA, hCaptcha, Turnstile) requires an external solving service.
 *
 * This module is everything UP TO the paid call: precise detection (type + sitekey) and a
 * pluggable solver with a CapSolver adapter. It is DORMANT unless HYPERCRAWL_CAPTCHA_API_KEY
 * is set — no key, no cost, no behavior change. With a key, `solveCaptchaOnPage` detects the
 * captcha, asks the solver for a token, and injects it into the page so the caller can submit.
 *
 * NOTE: detection + solver-protocol logic is unit-tested with fakes/mocks; the live
 * end-to-end solve (real captcha -> real CapSolver -> token accepted by the site) needs a key
 * to verify, and token-injection specifics vary per site.
 */

export type CaptchaType = "recaptcha-v2" | "recaptcha-v3" | "hcaptcha" | "turnstile";

export interface CaptchaChallenge {
  type: CaptchaType;
  sitekey?: string;
}

/** Pull the nearest data-sitekey to an anchor (the widget div), scanning a window around it. */
function sitekeyNear(html: string, anchorIdx: number): string | undefined {
  const slice = html.slice(Math.max(0, anchorIdx - 300), anchorIdx + 300);
  return /data-sitekey=["']([^"']+)["']/.exec(slice)?.[1];
}

function recaptchaV3Sitekey(html: string): string | undefined {
  const sourcePattern = /\bsrc\s*=\s*["']([^"']+)["']/gi;
  for (const match of html.matchAll(sourcePattern)) {
    try {
      const url = new URL(match[1]!, "https://invalid.example");
      if (!url.pathname.endsWith("/recaptcha/api.js")) continue;
      const sitekey = url.searchParams.get("render");
      if (sitekey && sitekey !== "explicit" && sitekey !== "onload") {
        return sitekey;
      }
    } catch {
      // Invalid source attributes cannot identify a captcha provider.
    }
  }
  return undefined;
}

function hasScriptFromHost(html: string, expectedHost: string): boolean {
  const sourcePattern = /\bsrc\s*=\s*["']([^"']+)["']/gi;
  for (const match of html.matchAll(sourcePattern)) {
    try {
      const url = new URL(match[1]!, "https://invalid.example");
      if (
        url.protocol === "https:" &&
        url.hostname.toLowerCase().replace(/\.$/, "") === expectedHost
      ) {
        return true;
      }
    } catch {
      // Invalid source attributes are not trusted provider signals.
    }
  }
  return false;
}

/**
 * Identify a visible captcha in rendered HTML and extract its sitekey. Checks the
 * distinctive widget classes / script srcs in priority order. Returns null when none.
 */
export function detectCaptcha(html: string): CaptchaChallenge | null {
  // STRONG signal first: an actual widget element. Its class names which captcha is being
  // presented to the user, and it carries the `data-sitekey` we must extract to solve it. A
  // mere script-src mention of a DIFFERENT provider (an edge-injected/migrated script, an
  // analytics include, a comment) must NOT shadow a real widget — e.g. a Cloudflare-fronted
  // page can still reference `challenges.cloudflare.com/turnstile` while the origin form
  // presents hCaptcha; reporting `turnstile` (with no sitekey) there silently strands the
  // real hCaptcha solve. So ALL widget-class checks run before any script-URL fallback.
  let idx = html.search(/class=["'][^"']*cf-turnstile/);
  if (idx >= 0) {
    const sitekey = sitekeyNear(html, idx);
    return sitekey ? { type: "turnstile", sitekey } : { type: "turnstile" };
  }
  idx = html.search(/class=["'][^"']*h-captcha/);
  if (idx >= 0) {
    const sitekey = sitekeyNear(html, idx);
    return sitekey ? { type: "hcaptcha", sitekey } : { type: "hcaptcha" };
  }
  idx = html.search(/class=["'][^"']*g-recaptcha/);
  if (idx >= 0) {
    const sitekey = sitekeyNear(html, idx);
    return sitekey ? { type: "recaptcha-v2", sitekey } : { type: "recaptcha-v2" };
  }

  // No recognizable widget element — fall back to the loaded script src.
  //
  // reCAPTCHA v3 (invisible, score-based) has no widget at all; it is identified by the
  // api.js `render=` param carrying the site key. The param may appear anywhere in the query
  // string, not just first (e.g. `?hl=en&render=<key>`). Crucially, `explicit` and `onload`
  // are reCAPTCHA *v2* explicit-render sentinels, NOT site keys — a v2 page loading
  // `api.js?render=explicit` must fall through to the v2 fallback rather than be reported as
  // v3 with a bogus `"explicit"` sitekey.
  const v3Sitekey = recaptchaV3Sitekey(html);
  if (v3Sitekey) {
    return { type: "recaptcha-v3", sitekey: v3Sitekey };
  }

  // Script-src-only signals (no widget present) — weakest, in the same provider priority.
  if (html.includes("challenges.cloudflare.com/turnstile")) return { type: "turnstile" };
  if (hasScriptFromHost(html, "js.hcaptcha.com")) return { type: "hcaptcha" };
  if (/recaptcha\/api\.js/.test(html)) return { type: "recaptcha-v2" };

  return null;
}

export interface SolveRequest {
  type: CaptchaType;
  sitekey: string;
  url: string;
  /** reCAPTCHA v3 page action (optional). */
  action?: string;
}

/** A captcha solver returns a token for the given challenge. */
export interface CaptchaSolver {
  solve(req: SolveRequest): Promise<string>;
}

export interface CapSolverOptions {
  apiKey: string;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  timeoutMs?: number;
  /** Injectable sleep (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
  endpoint?: string;
}

const CAPSOLVER_TASK: Record<CaptchaType, string> = {
  "recaptcha-v2": "ReCaptchaV2TaskProxyLess",
  "recaptcha-v3": "ReCaptchaV3TaskProxyLess",
  hcaptcha: "HCaptchaTaskProxyLess",
  turnstile: "AntiTurnstileTaskProxyLess",
};

/**
 * CapSolver adapter (https://docs.capsolver.com). createTask -> poll getTaskResult ->
 * return the token. Covers reCAPTCHA v2/v3, hCaptcha, and Cloudflare Turnstile via the
 * ...ProxyLess task types. All IO is injectable so the protocol is unit-tested without
 * network.
 */
export function createCapSolver(opts: CapSolverOptions): CaptchaSolver {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const base = opts.endpoint ?? "https://api.capsolver.com";
  const pollIntervalMs = opts.pollIntervalMs ?? 3000;
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  const post = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
    const res = await fetchImpl(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return (await res.json()) as Record<string, unknown>;
  };

  const errDesc = (r: Record<string, unknown>): string =>
    String(r.errorDescription ?? r.errordescription ?? "unknown");

  return {
    async solve(req: SolveRequest): Promise<string> {
      const task: Record<string, unknown> = {
        type: CAPSOLVER_TASK[req.type],
        websiteURL: req.url,
        websiteKey: req.sitekey,
      };
      if (req.type === "recaptcha-v3") task.pageAction = req.action ?? "verify";

      const created = await post("/createTask", { clientKey: opts.apiKey, task });
      if (created.errorId && created.errorId !== 0) {
        throw new Error(`capsolver_create_failed: ${errDesc(created)}`);
      }
      const taskId = created.taskId as string;

      let elapsed = 0;
      while (elapsed < timeoutMs) {
        const r = await post("/getTaskResult", { clientKey: opts.apiKey, taskId });
        if (r.errorId && r.errorId !== 0) {
          throw new Error(`capsolver_result_failed: ${errDesc(r)}`);
        }
        if (r.status === "ready") {
          const sol = (r.solution ?? {}) as Record<string, unknown>;
          const token = (sol.gRecaptchaResponse ?? sol.token ?? sol.captchaToken) as string | undefined;
          if (!token) throw new Error("capsolver_no_token_in_solution");
          return token;
        }
        await sleep(pollIntervalMs);
        elapsed += pollIntervalMs;
      }
      throw new Error("capsolver_timeout");
    },
  };
}

/** Build a solver from the environment. Returns null (dormant) when no key is configured. */
export function solverFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): CaptchaSolver | null {
  const apiKey = env.HYPERCRAWL_CAPTCHA_API_KEY?.trim();
  if (!apiKey) return null;
  return createCapSolver(fetchImpl ? { apiKey, fetchImpl } : { apiKey });
}

/** Minimal page surface the on-page solver needs (Playwright's Page satisfies it). */
export interface SolvablePage {
  content(): Promise<string>;
  url(): string;
  /** Evaluate a JS expression string in page context (Playwright's string overload). */
  evaluate(expression: string): Promise<unknown>;
}

export interface SolveOnPageResult {
  solved: boolean;
  type?: CaptchaType;
}

/**
 * Page-context injector, kept as a STRING (not a TS function passed to evaluate) on purpose:
 * bundlers like esbuild/tsx rewrite named functions with helper refs (e.g. `__name`) that
 * don't exist in the browser, which breaks Playwright's function serialization. A plain
 * string expression is bundler-proof. Sets the captcha's response field(s) so the page's
 * own form can submit.
 */
const INJECT_SRC = `function(arg){
  var token = arg.token, type = arg.type;
  function setVal(sel){ var n = document.querySelectorAll(sel); for (var i=0;i<n.length;i++){ n[i].value = token; } }
  if (type === "recaptcha-v2" || type === "recaptcha-v3") { setVal('textarea[name="g-recaptcha-response"]'); setVal("#g-recaptcha-response"); }
  else if (type === "hcaptcha") { setVal('textarea[name="h-captcha-response"]'); setVal('textarea[name="g-recaptcha-response"]'); }
  else if (type === "turnstile") { setVal('input[name="cf-turnstile-response"]'); }
}`;

/** Build the page.evaluate() expression string that injects `token` for `type`. */
export function buildInjectExpression(type: CaptchaType, token: string): string {
  return `(${INJECT_SRC})(${JSON.stringify({ type, token })})`;
}

/**
 * Best-effort page expression to ADVANCE after a token injection: click a submit control,
 * else submit the nearest form. Generic across form-based captcha pages (verified on the
 * reCAPTCHA-v2 demo); callback-only widgets may resolve without this. Kept as a string for
 * the same bundler-proofing reason as the injector.
 */
export function buildAdvanceExpression(): string {
  return `(function(){var b=document.querySelector('button[type=submit],input[type=submit],#recaptcha-demo-submit');if(b){b.click();return;}var f=document.querySelector('form');if(f){try{f.submit();}catch(e){}}})()`;
}

/**
 * Detect a captcha on the live page, solve it via `solver`, and inject the token. Returns
 * { solved:false } when there is no captcha or no sitekey. The caller is responsible for
 * submitting the form / re-navigating after a solve.
 */
export async function solveCaptchaOnPage(page: SolvablePage, solver: CaptchaSolver): Promise<SolveOnPageResult> {
  const html = await page.content();
  const challenge = detectCaptcha(html);
  if (!challenge || !challenge.sitekey) return { solved: false };

  const token = await solver.solve({ type: challenge.type, sitekey: challenge.sitekey, url: page.url() });
  await page.evaluate(buildInjectExpression(challenge.type, token));
  return { solved: true, type: challenge.type };
}

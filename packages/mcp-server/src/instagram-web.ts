/**
 * Instagram calls made from INSIDE the logged-in, account-pinned page, the way
 * Instagram's own web app makes them: same origin, the page's cookies, its CSRF
 * token and the web app id. Nothing here opens a browser; callers run it inside
 * withAccountBrowser, so the request leaves through the account's own exit.
 */

import { cheerio } from "@hypercrawl/core";
import { hasEgressRouteGuard } from "@hypercrawl/core/egress";

export const IG_ORIGIN = "https://www.instagram.com";
/** The id Instagram's web app sends on every API call. */
const WEB_APP_ID = "936619743392459";

export interface IgCall { method: "GET" | "POST"; path: string; form?: Record<string, string> }
export interface IgResponse { status: number; json: unknown; retryAfterSec?: number }

interface IgPage {
  url(): string;
  content(): Promise<string>;
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  evaluate<A, R>(fn: (arg: A) => Promise<R>, arg: A): Promise<R>;
  setJavaScriptEnabled(enabled: boolean): Promise<void>;
  setRequestInterception(enabled: boolean): Promise<void>;
  mainFrame(): unknown;
  on(event: "request", handler: (request: ApiPageRequest) => void): unknown;
  off(event: "request", handler: (request: ApiPageRequest) => void): unknown;
  on(event: "response", handler: (response: ApiPageResponse) => void): unknown;
  off(event: "response", handler: (response: ApiPageResponse) => void): unknown;
}
interface ApiPageRequest {
  url(): string; method(): string; isNavigationRequest(): boolean; frame(): unknown;
  isInterceptResolutionHandled?(): boolean;
  continueRequestOverrides?(): Record<string, unknown>;
  continue(overrides?: Record<string, unknown>, priority?: number): Promise<void>;
  abort(errorCode?: string, priority?: number): Promise<void>;
}
interface ApiPageResponse {
  url(): string; status(): number; headers(): Record<string, string>;
  request(): Pick<ApiPageRequest, "isNavigationRequest" | "frame">;
}

/** Our conservative spacing policy, not a claimed Instagram quota. */
export const IG_REQUEST_GAP_MS = 5_000;
export const IG_OPERATION_GAP_MS = 10_000;
interface RequestClock { now(): number; sleep(ms: number): Promise<void> }
interface RequestControl {
  clock: RequestClock; nextAt: number; deadline: number; refusal?: IgResponse; retryAfterMs: number;
  handler?: (request: ApiPageRequest) => void;
  allowed?: { method: string; url: string };
}
export const IG_READ_BUDGET_MS = 30_000;
export class InstagramRequestDeferredError extends Error {
  readonly retryAfterSec = 10;
  constructor() { super("Instagram operation exhausted its local request budget"); }
}
const controls = new WeakMap<object, RequestControl>();
const realClock: RequestClock = { now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

/** Bind a clock to one page; used by offline transport tests without sleeping. */
export function configureInstagramRequestClock(page: object, clock: RequestClock): void {
  controls.set(page, { clock, nextAt: 0, deadline: clock.now() + IG_READ_BUDGET_MS, retryAfterMs: 0 });
}
function control(page: object): RequestControl {
  let state = controls.get(page);
  if (!state) { state = { clock: realClock, nextAt: 0, deadline: realClock.now() + IG_READ_BUDGET_MS, retryAfterMs: 0 }; controls.set(page, state); }
  return state;
}
async function pace(page: object): Promise<void> {
  const state = control(page);
  if (Math.max(state.nextAt, state.clock.now()) >= state.deadline) throw new InstagramRequestDeferredError();
  const wait = Math.max(0, state.nextAt - state.clock.now());
  // Reserve before awaiting so parallel callers cannot claim the same slot.
  state.nextAt = Math.max(state.nextAt, state.clock.now()) + IG_REQUEST_GAP_MS;
  if (wait) await state.clock.sleep(wait);
  if (state.clock.now() >= state.deadline) throw new InstagramRequestDeferredError();
}
export function instagramRetryAfterMs(page: object): number { return control(page).retryAfterMs; }
export function limitInstagramRequestBudget(page: object, remainingMs: number): void {
  const state = control(page);
  state.deadline = Math.min(state.deadline, state.clock.now() + remainingMs);
  if (remainingMs <= 0) throw new InstagramRequestDeferredError();
}
function remainingBudget(page: object): number {
  const state = control(page);
  const remaining = Math.floor(state.deadline - state.clock.now());
  if (remaining <= 0) throw new InstagramRequestDeferredError();
  return remaining;
}

function retryAfter(raw: string | null | undefined, now: number): number | undefined {
  if (raw == null) return undefined;
  const value = raw.trim();
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - now) / 1000);
  return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : undefined;
}
function endpointFamily(path: string): string {
  if (path === "/") return "bootstrap";
  if (path.startsWith("/api/v1/users/web_profile_info/")) return "profile_lookup";
  if (path.startsWith("/api/v1/friendships/show/")) return "friendship_status";
  if (path.startsWith("/api/v1/friendships/")) return "friendships";
  if (path.startsWith("/graphql/query/")) return "story_read";
  if (path.startsWith("/api/v1/accounts/")) return "viewer";
  if (path.startsWith("/api/v1/direct_v2/")) return "direct";
  return "other";
}
function observed(page: object, call: IgCall, response: IgResponse): IgResponse {
  const state = control(page);
  const code = igProblem(response);
  if (code && ["RATE_LIMITED", "LOGIN_REQUIRED", "CHALLENGE", "CHECKPOINT"].includes(code)) state.refusal = response;
  if (code === "RATE_LIMITED" && response.retryAfterSec !== undefined) state.retryAfterMs = Math.max(state.retryAfterMs, response.retryAfterSec * 1000);
  // Never include URLs, query strings, target ids, response bodies or credentials.
  console.info("[instagram-request]", { family: endpointFamily(call.path), method: call.method, status: response.status, code });
  return response;
}

/** No feed scripts or their autonomous GraphQL/polling requests on API reads. */
async function prepareApiPage(page: IgPage, forceHome = false): Promise<IgResponse | null> {
  const state = control(page);
  if (state.refusal) return state.refusal;
  await page.setJavaScriptEnabled(false);
  if (!state.handler) {
    const handler = (request: ApiPageRequest): void => {
      if (request.isInterceptResolutionHandled?.()) return;
      let allowed = false;
      try {
        const url = new URL(request.url());
        const document = request.isNavigationRequest() && request.frame() === page.mainFrame() && url.origin === IG_ORIGIN;
        const explicit = state.allowed?.method === request.method() && state.allowed.url === request.url();
        allowed = document || explicit;
      } catch { /* Unknown traffic is blocked. */ }
      // Cooperative interception (explicit priorities), so the egress route guard on
      // this page still decides too: a refusal from either handler wins over a continue.
      void (allowed
        ? request.continue(request.continueRequestOverrides?.() ?? {}, 0)
        : request.abort("blockedbyclient", 1_000)).catch(() => {});
    };
    page.on("request", handler);
    try { await page.setRequestInterception(true); state.handler = handler; }
    catch (err) { page.off("request", handler); throw err; }
  }
  if (!forceHome && page.url().startsWith(`${IG_ORIGIN}/`)) return null;
  await pace(page);
  let navigation: { status?(): number; headers?(): Record<string, string> } | null;
  const onResponse = (response: ApiPageResponse): void => {
    const request = response.request();
    if (!request.isNavigationRequest() || request.frame() !== page.mainFrame() || !response.url().startsWith(`${IG_ORIGIN}/`)) return;
    const status = response.status();
    if (status !== 429 && status !== 401) return;
    const retryAfterSec = retryAfter(response.headers()["retry-after"], state.clock.now());
    observed(page, { method: "GET", path: "/" }, { status, json: null, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) });
  };
  // Navigation may receive refusal headers and then time out waiting for HTML.
  // Retain those headers without reading a body or admitting subresource errors.
  page.on("response", onResponse);
  try {
    navigation = await page.goto(`${IG_ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: remainingBudget(page) }) as typeof navigation;
  } catch (err) {
    if (state.refusal) return state.refusal;
    if (err instanceof Error && err.name === "TimeoutError") throw new InstagramRequestDeferredError();
    throw err;
  } finally { page.off("response", onResponse); }
  if (state.refusal) return state.refusal;
  const status = navigation?.status?.() ?? 0;
  const headers = navigation?.headers?.();
  const retryAfterSec = retryAfter(headers?.["retry-after"] ?? headers?.["Retry-After"], state.clock.now());
  if (status !== 200) return observed(page, { method: "GET", path: "/" }, { status, json: null, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) });
  const url = new URL(page.url());
  let message: string | undefined;
  if (url.origin !== IG_ORIGIN) message = "unexpected navigation";
  else if (/^\/accounts\/(?:login|two_factor_authentication)(?:\/|$)/.test(url.pathname)) message = "login_required";
  else if (/^\/challenge(?:\/|$)/.test(url.pathname)) message = "challenge_required";
  else if (/^\/checkpoint(?:\/|$)/.test(url.pathname)) message = "checkpoint_required";
  else if (url.pathname !== "/") message = "unexpected navigation";
  else if (/href="(?:https:\/\/www\.instagram\.com)?\/accounts\/login\//.test(await page.content())) message = "login_required";
  if (message) return observed(page, { method: "GET", path: "/" }, { status: 200, json: { status: "fail", message } });
  observed(page, { method: "GET", path: "/" }, { status, json: { status: "ok" } });
  return null;
}

/** Restore scripts only for the explicit interactive action, never after a read. */
export async function prepareInstagramInteraction(page: unknown): Promise<void> {
  const p = page as IgPage;
  if (control(p).refusal) throw new Error("Instagram refused the preceding request");
  await pace(p);
  const state = control(p);
  if (state.handler) {
    // Interception also carries the egress guard; switch it off only when no guard
    // relies on it (e.g. under HYPERCRAWL_ALLOW_PRIVATE_NETWORK=1).
    if (!hasEgressRouteGuard(p)) await p.setRequestInterception(false);
    p.off("request", state.handler);
    state.handler = undefined;
  }
  await p.setJavaScriptEnabled(true);
}

/** Runs in the browser. Kept free of outside references so it serializes. */
async function inPage(r: IgCall & { url: string; appId: string; timeoutMs: number }): Promise<{ status: number; text: string; retryAfter: string | null } | { deferred: true }> {
  const doc = (globalThis as unknown as { document: { cookie: string } }).document;
  const csrf = /(?:^|;\s*)csrftoken=([^;]+)/.exec(doc.cookie)?.[1] ?? "";
  const headers: Record<string, string> = { "X-IG-App-ID": r.appId, "X-CSRFToken": csrf, "X-Requested-With": "XMLHttpRequest" };
  if (r.form) headers["Content-Type"] = "application/x-www-form-urlencoded";
  const signal = AbortSignal.timeout(r.timeoutMs);
  try {
    const res = await fetch(r.url, {
      method: r.method, credentials: "include", headers, signal,
      ...(r.form ? { body: new URLSearchParams(r.form).toString() } : {}),
    });
    // These headers already establish a hard refusal. A slow/unreadable body
    // cannot downgrade a known 429/401 into a retryable local timeout.
    if (res.status === 429 || res.status === 401) {
      void res.body?.cancel().catch(() => {});
      return { status: res.status, text: "", retryAfter: res.headers?.get("retry-after") ?? null };
    }
    return { status: res.status, text: await res.text(), retryAfter: res.headers?.get("retry-after") ?? null };
  } catch (err) {
    if (signal.aborted) return { deferred: true };
    throw err;
  }
}

/** One authenticated call from the page; `json` is null when the body is not JSON. */
export async function igRequest(page: unknown, call: IgCall, beforeRequest?: () => void): Promise<IgResponse> {
  const p = page as IgPage;
  const refused = await prepareApiPage(p);
  if (refused) return refused;
  await pace(p);
  if (control(p).refusal) return control(p).refusal!;
  const request = { ...call, url: IG_ORIGIN + call.path, appId: WEB_APP_ID, timeoutMs: remainingBudget(p) };
  const state = control(p);
  state.allowed = { method: call.method, url: request.url };
  let raw: Awaited<ReturnType<typeof inPage>>;
  try {
    // A write is attempted only after local pacing and deadline checks pass.
    beforeRequest?.();
    raw = await p.evaluate(inPage, request);
  } finally { state.allowed = undefined; }
  if ("deferred" in raw) throw new InstagramRequestDeferredError();
  let json: unknown = null;
  try {
    json = raw.text ? JSON.parse(raw.text) : null;
  } catch {
    json = null;
  }
  const retryAfterSec = retryAfter(raw.retryAfter, control(p).clock.now());
  return observed(p, call, { status: raw.status, json, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) });
}

/**
 * Who this session is logged in as. Null when the protected self read does not
 * identify the session; public profile data is never a substitute.
 */
export async function readViewer(page: unknown): Promise<{ igUserId: string; username: string } | null> {
  const result = await readViewerResult(page);
  return result.ok ? { igUserId: result.igUserId, username: result.username } : null;
}

export type ViewerResult = { ok: true; igUserId: string; username: string } | { ok: false; code: IgCode };

/** The current web client's viewer module names the session, not a viewed profile. */
function bootstrapViewerId(html: string): { id: string } | { code: IgCode } {
  if (html.length > 10_000_000) return { code: "UNREADABLE" };
  const ids = new Set<string>();
  let nodes = 0, invalid = false, loggedOut = false;
  const visit = (value: unknown, depth = 0): void => {
    if (++nodes > 80_000 || depth > 32) { invalid = true; return; }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value) && value[0] === "PolarisViewer" && Array.isArray(value[1])) {
      const data = value[2] as { id?: unknown } | null;
      const id = data?.id;
      if (id === null || id === "0" || id === 0) loggedOut = true;
      else if ((typeof id === "string" || (typeof id === "number" && Number.isSafeInteger(id))) && IG_ID.test(String(id))) ids.add(String(id));
      else invalid = true;
      return;
    }
    for (const child of Object.values(value)) visit(child, depth + 1);
  };
  const $ = cheerio.load(html);
  for (const script of $('script[type="application/json"]').toArray()) {
    const text = $(script).text();
    if (text.length > 5_000_000) { invalid = true; break; }
    try { visit(JSON.parse(text)); } catch { /* Non-JSON scripts cannot establish identity. */ }
    if (nodes > 80_000) break;
  }
  if (invalid || ids.size > 1 || (loggedOut && ids.size > 0)) return { code: "UNREADABLE" };
  if (loggedOut) return { code: "LOGIN_REQUIRED" };
  return ids.size === 1 ? { id: [...ids][0]! } : { code: "UNREADABLE" };
}

/** Verification retains refusals and never calls the retired web REST inbox. */
export async function readViewerResult(page: unknown): Promise<ViewerResult> {
  const p = page as IgPage;
  const refused = await prepareApiPage(p, true);
  if (refused) return { ok: false, code: igProblem(refused) ?? "UNREADABLE" };
  const viewer = bootstrapViewerId(await p.content());
  if ("code" in viewer) return { ok: false, code: viewer.code };
  // This protected endpoint supplies only the username we return. Never log or
  // retain its other account settings. A signed-out HTML200 is not success.
  const res = await igRequest(page, { method: "GET", path: "/api/v1/accounts/edit/web_form_data/" });
  const problem = igProblem(res);
  if (problem) {
    // This is the protected self endpoint, not an unavailable prospect's profile.
    const code = problem === "TARGET_UNAVAILABLE" ? "UNREADABLE" : problem;
    console.warn("[instagram-verify] identity unavailable", { status: res.status, code });
    return { ok: false, code };
  }
  const username = (res.json as { form_data?: { username?: unknown } } | null)?.form_data?.username;
  if (typeof username !== "string" || !IG_HANDLE.test(username)) return { ok: false, code: "UNREADABLE" };
  return { ok: true, igUserId: viewer.id, username };
}

/** Instagram outcomes, as section 4.1 of the design names them. */
export type IgCode = "RATE_LIMITED" | "CHALLENGE" | "CHECKPOINT" | "LOGIN_REQUIRED" | "TARGET_UNAVAILABLE" | "UNREADABLE";

/**
 * What went wrong with an Instagram answer, or null when it is a plain success.
 * The signals are the ones EngageMate learned (its `_restriction`): Instagram
 * often answers a block as HTTP 400 with a message, not as a 429.
 */
export function igProblem(res: IgResponse): IgCode | null {
  if (res.status === 429) return "RATE_LIMITED";
  if (res.status === 401) return "LOGIN_REQUIRED";
  const j = (res.json && typeof res.json === "object" ? res.json : {}) as Record<string, unknown>;
  if (j.require_login === true) return "LOGIN_REQUIRED";
  if (j.checkpoint_url) return "CHECKPOINT";
  if (j.challenge) return "CHALLENGE";
  const said = ["message", "error_type", "error_user_title", "error_user_msg"]
    .map((k) => (typeof j[k] === "string" ? (j[k] as string).slice(0, 512).toLowerCase() : "")).join(" ");
  if (said.includes("checkpoint")) return "CHECKPOINT";
  if (said.includes("challenge_required")) return "CHALLENGE";
  if (/login_required|login required/.test(said)) return "LOGIN_REQUIRED";
  if (/please wait|rate limit|feedback_required/.test(said) || j.spam === true) return "RATE_LIMITED";
  if (res.status === 404 || /not authorized to view|user not found|not found/.test(said)) return "TARGET_UNAVAILABLE";
  if (res.status !== 200 || j.status !== "ok") return "UNREADABLE";
  return null;
}

/** A rate-limited account rests a full day before it is used again (design 4.1). */
export const RATE_LIMIT_COOLDOWN_MS = 24 * 3_600_000;

/** How an Instagram outcome should change the account's health. */
export function healthAfter(code: string | undefined): "ok" | "soft" | "rate_limited" | "login" {
  if (!code || code === "TARGET_UNAVAILABLE" || code === "ALREADY_DONE") return "ok";
  if (code === "RATE_LIMITED") return "rate_limited";
  if (code === "LOGIN_REQUIRED" || code === "CHALLENGE" || code === "CHECKPOINT") return "login";
  return "soft";
}

/** The failure half of the envelope. Only transient transport-like problems are retryable. */
export function igFailure(code: string, retryAfterSec?: number): Record<string, unknown> {
  return { ok: false, code, retryable: code === "PROXY_ERROR" || code === "UNREADABLE", ...(retryAfterSec ? { retryAfterSec } : {}) };
}

export const IG_ID = /^[1-9][0-9]{0,31}$/;
export const IG_HANDLE = /^[A-Za-z0-9._]{1,30}$/;

/** A user by handle (`web_profile_info`), or the code for why it cannot be read. */
export async function lookupUser(page: unknown, username: string): Promise<
  { ok: true; id: string; username: string; isPrivate: boolean; followedByViewer: boolean } | { ok: false; code: IgCode }
> {
  const res = await igRequest(page, { method: "GET", path: `/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}` }); // review-gate:allow -- Instagram API URL, not an operator file path.
  const problem = igProblem(res);
  if (problem) return { ok: false, code: problem };
  const user = (res.json as { data?: { user?: Record<string, unknown> | null } }).data?.user;
  if (!user) return { ok: false, code: "TARGET_UNAVAILABLE" };
  if (typeof user.id !== "string" || !IG_ID.test(user.id)) return { ok: false, code: "UNREADABLE" };
  return { ok: true, id: user.id, username: typeof user.username === "string" ? user.username : username,
    isPrivate: user.is_private === true, followedByViewer: user.followed_by_viewer === true };
}

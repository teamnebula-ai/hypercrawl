/**
 * Instagram calls made from INSIDE the logged-in, account-pinned page, the way
 * Instagram's own web app makes them: same origin, the page's cookies, its CSRF
 * token and the web app id. Nothing here opens a browser; callers run it inside
 * withAccountBrowser, so the request leaves through the account's own exit.
 */

import { load } from "cheerio";

export const IG_ORIGIN = "https://www.instagram.com";
/** The id Instagram's web app sends on every API call. */
const WEB_APP_ID = "936619743392459";

export interface IgCall { method: "GET" | "POST"; path: string; form?: Record<string, string> }
export interface IgResponse { status: number; json: unknown }

interface IgPage {
  url(): string;
  content(): Promise<string>;
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  evaluate<A, R>(fn: (arg: A) => Promise<R>, arg: A): Promise<R>;
}

/** Runs in the browser. Kept free of outside references so it serializes. */
async function inPage(r: IgCall & { url: string; appId: string }): Promise<{ status: number; text: string }> {
  const doc = (globalThis as unknown as { document: { cookie: string } }).document;
  const csrf = /(?:^|;\s*)csrftoken=([^;]+)/.exec(doc.cookie)?.[1] ?? "";
  const headers: Record<string, string> = { "X-IG-App-ID": r.appId, "X-CSRFToken": csrf, "X-Requested-With": "XMLHttpRequest" };
  if (r.form) headers["Content-Type"] = "application/x-www-form-urlencoded";
  const res = await fetch(r.url, {
    method: r.method, credentials: "include", headers,
    ...(r.form ? { body: new URLSearchParams(r.form).toString() } : {}),
  });
  return { status: res.status, text: await res.text() };
}

/** One authenticated call from the page; `json` is null when the body is not JSON. */
export async function igRequest(page: unknown, call: IgCall): Promise<IgResponse> {
  const p = page as IgPage;
  if (!p.url().startsWith(`${IG_ORIGIN}/`)) {
    await p.goto(`${IG_ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  }
  const raw = await p.evaluate(inPage, { ...call, url: IG_ORIGIN + call.path, appId: WEB_APP_ID });
  let json: unknown = null;
  try {
    json = raw.text ? JSON.parse(raw.text) : null;
  } catch {
    json = null;
  }
  return { status: raw.status, json };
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
  const $ = load(html);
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
  const navigation = await p.goto(`${IG_ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: 60_000 }) as { status?(): number } | null;
  const status = navigation?.status?.();
  if (status !== 200) return { ok: false, code: status === 429 ? "RATE_LIMITED" : status === 401 ? "LOGIN_REQUIRED" : "UNREADABLE" };
  const url = new URL(p.url());
  if (url.origin !== IG_ORIGIN) return { ok: false, code: "UNREADABLE" };
  if (/^\/accounts\/(?:login|two_factor_authentication)(?:\/|$)/.test(url.pathname)) return { ok: false, code: "LOGIN_REQUIRED" };
  if (/^\/challenge(?:\/|$)/.test(url.pathname)) return { ok: false, code: "CHALLENGE" };
  if (/^\/checkpoint(?:\/|$)/.test(url.pathname)) return { ok: false, code: "CHECKPOINT" };
  if (url.pathname !== "/") return { ok: false, code: "UNREADABLE" };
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

/**
 * Instagram calls made from INSIDE the logged-in, account-pinned page, the way
 * Instagram's own web app makes them: same origin, the page's cookies, its CSRF
 * token and the web app id. Nothing here opens a browser; callers run it inside
 * withAccountBrowser, so the request leaves through the account's own exit.
 */

export const IG_ORIGIN = "https://www.instagram.com";
/** The id Instagram's web app sends on every API call. */
const WEB_APP_ID = "936619743392459";

export interface IgCall { method: "GET" | "POST"; path: string; form?: Record<string, string> }
export interface IgResponse { status: number; json: unknown }

interface IgPage {
  url(): string;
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
 * Who this session is logged in as. The DM inbox names its viewer (EngageMate
 * used the same read as its pre-send identity check). Null when Instagram does
 * not say, which the caller treats as "unknown", never as a name.
 */
export async function readViewer(page: unknown): Promise<{ igUserId: string; username: string } | null> {
  const result = await readViewerResult(page);
  return result.ok ? { igUserId: result.igUserId, username: result.username } : null;
}

export type ViewerResult = { ok: true; igUserId: string; username: string } | { ok: false; code: IgCode };

/** Verification must retain the actual login/challenge/rate-limit outcome. */
export async function readViewerResult(page: unknown): Promise<ViewerResult> {
  const res = await igRequest(page, { method: "GET", path: "/api/v1/direct_v2/inbox/?limit=1" });
  const problem = igProblem(res);
  if (problem) {
    // This is the viewer's own inbox, not an unavailable prospect's profile.
    const code = problem === "TARGET_UNAVAILABLE" ? "UNREADABLE" : problem;
    console.warn("[instagram-verify] identity unavailable", { status: res.status, code });
    return { ok: false, code };
  }
  const viewer = (res.json as { viewer?: { pk?: unknown; username?: unknown } } | null)?.viewer;
  if (!viewer || typeof viewer.username !== "string" || !IG_HANDLE.test(viewer.username)) return { ok: false, code: "UNREADABLE" };
  if ((typeof viewer.pk !== "string" && typeof viewer.pk !== "number") || !IG_ID.test(String(viewer.pk))) return { ok: false, code: "UNREADABLE" };
  return { ok: true, igUserId: String(viewer.pk), username: viewer.username };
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

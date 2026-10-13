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
  const res = await igRequest(page, { method: "GET", path: "/api/v1/direct_v2/inbox/?limit=1" });
  const viewer = (res.json as { viewer?: { pk?: unknown; username?: unknown } } | null)?.viewer;
  if (res.status !== 200 || !viewer || typeof viewer.username !== "string" || !viewer.username) return null;
  if (typeof viewer.pk !== "string" && typeof viewer.pk !== "number") return null;
  return { igUserId: String(viewer.pk), username: viewer.username };
}

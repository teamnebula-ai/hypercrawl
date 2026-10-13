/**
 * One page of a source account's followers, read as an org's own account
 * (design: hyperscale#497, H6). The reads are the ones EngageMate used:
 * `web_profile_info` to resolve the source, `/api/v1/friendships/{id}/followers/`
 * for the page, plus `friendships/show_many` for this account's relationship to
 * each follower. Every call runs inside withAccountBrowser's page.
 *
 * The cursor is opaque: Instagram's `next_max_id` wrapped with the source it
 * belongs to, so a cursor cannot be replayed against a different source.
 */

import { igProblem, igRequest, type IgCode } from "./instagram-web.js";

export interface FollowersRequest {
  source: { username?: string; igUserId?: string };
  cursor?: { sourceId: string; username?: string; maxId: string };
  pageSize: number;
}

export interface Candidate {
  igUserId: string;
  username: string;
  isPrivate: boolean | null;
  followsViewer: boolean | null;
  followedByViewer: boolean | null;
  hasStory: boolean | null;
}

export type FollowersOutcome =
  | { ok: true; source: { igUserId: string }; candidates: Candidate[]; nextCursor: string | null; exhausted: boolean }
  | { ok: false; code: IgCode };

const HANDLE = /^[A-Za-z0-9._]{1,30}$/;
const IG_ID = /^[1-9][0-9]{0,31}$/;

function encodeCursor(sourceId: string, username: string | undefined, maxId: string): string {
  return Buffer.from(JSON.stringify({ s: sourceId, u: username, m: maxId })).toString("base64url");
}

function decodeCursor(raw: string): FollowersRequest["cursor"] | null {
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { s?: unknown; u?: unknown; m?: unknown };
    if (typeof c.s !== "string" || !IG_ID.test(c.s) || typeof c.m !== "string" || !c.m || c.m.length > 2048) return null;
    return { sourceId: c.s, maxId: c.m, ...(typeof c.u === "string" ? { username: c.u } : {}) };
  } catch {
    return null;
  }
}

/** Validate the request body; a string is the 400 message. */
export function parseFollowersBody(body: unknown): FollowersRequest | string {
  const b = (body ?? {}) as { source?: Record<string, unknown>; cursor?: unknown; pageSize?: unknown };
  const username = typeof b.source?.username === "string" ? b.source.username.toLowerCase() : undefined;
  const igUserId = typeof b.source?.igUserId === "string" ? b.source.igUserId : undefined;
  if (username !== undefined && !HANDLE.test(username)) return "source.username is not an Instagram handle";
  if (igUserId !== undefined && !IG_ID.test(igUserId)) return "source.igUserId must be a numeric Instagram id";
  if (!username && !igUserId) return "source needs username or igUserId";
  const pageSize = b.pageSize ?? 25;
  if (typeof pageSize !== "number" || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50) return "pageSize must be 1-50";
  let cursor: FollowersRequest["cursor"];
  if (b.cursor !== undefined && b.cursor !== null) {
    cursor = typeof b.cursor === "string" ? decodeCursor(b.cursor) ?? undefined : undefined;
    if (!cursor) return "cursor is not one this server issued";
    if (cursor.sourceId !== igUserId && (!username || cursor.username !== username)) return "cursor belongs to a different source";
  }
  return { source: { ...(username ? { username } : {}), ...(igUserId ? { igUserId } : {}) }, pageSize, ...(cursor ? { cursor } : {}) };
}

const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

/** A Story is live for a day after `latest_reel_media` (epoch seconds); 0 means none. */
function hasStory(reel: unknown, nowMs: number): boolean | null {
  if (typeof reel !== "number" || !Number.isFinite(reel) || reel < 0) return null;
  return reel > 0 && nowMs / 1000 - reel < 86_400;
}

/** Fetch and parse one page. Never returns an empty page for an unreadable one. */
export async function harvestFollowersPage(page: unknown, req: FollowersRequest, nowMs = Date.now()): Promise<FollowersOutcome> {
  let sourceId = req.cursor?.sourceId ?? req.source.igUserId;
  if (!sourceId) {
    const res = await igRequest(page, { method: "GET", path: `/api/v1/users/web_profile_info/?username=${encodeURIComponent(req.source.username!)}` });
    const problem = igProblem(res);
    if (problem) return { ok: false, code: problem };
    const user = (res.json as { data?: { user?: Record<string, unknown> | null } }).data?.user;
    if (!user) return { ok: false, code: "TARGET_UNAVAILABLE" };
    if (typeof user.id !== "string" || !IG_ID.test(user.id)) return { ok: false, code: "UNREADABLE" };
    if (user.is_private === true && user.followed_by_viewer !== true) return { ok: false, code: "TARGET_UNAVAILABLE" };
    sourceId = user.id;
  }

  const query = `count=${req.pageSize}${req.cursor ? `&max_id=${encodeURIComponent(req.cursor.maxId)}` : ""}`;
  const res = await igRequest(page, { method: "GET", path: `/api/v1/friendships/${sourceId}/followers/?${query}` });
  const problem = igProblem(res);
  if (problem) return { ok: false, code: problem };
  const body = res.json as { users?: unknown; next_max_id?: unknown; has_more?: unknown };
  const next = typeof body.next_max_id === "string" && body.next_max_id ? body.next_max_id : null;
  // Instagram's own consistency rules (EngageMate's parse_followers): a page that
  // says "more" without a cursor, or hands back the cursor it was given, is unreadable.
  if (!Array.isArray(body.users) || typeof body.has_more !== "boolean" || body.has_more !== (next !== null) || (next && next === req.cursor?.maxId)) {
    return { ok: false, code: "UNREADABLE" };
  }
  const users: Array<{ id: string; username: string; node: Record<string, unknown> }> = [];
  for (const u of body.users as Array<Record<string, unknown>>) {
    const id = String(u?.pk ?? u?.pk_id ?? u?.id ?? "");
    if (!IG_ID.test(id) || typeof u.username !== "string" || !HANDLE.test(u.username)) return { ok: false, code: "UNREADABLE" };
    if (!users.some((x) => x.id === id)) users.push({ id, username: u.username, node: u });
  }

  let statuses: Record<string, Record<string, unknown>> = {};
  if (users.length) {
    const rel = await igRequest(page, { method: "POST", path: "/api/v1/friendships/show_many/", form: { user_ids: users.map((u) => u.id).join(",") } });
    const relProblem = igProblem(rel);
    if (relProblem) return { ok: false, code: relProblem };
    statuses = ((rel.json as { friendship_statuses?: typeof statuses }).friendship_statuses) ?? {};
  }
  const candidates = users.map(({ id, username, node }): Candidate => {
    const s = statuses[id] ?? {};
    return {
      igUserId: id, username,
      isPrivate: bool(node.is_private) ?? bool(s.is_private),
      followsViewer: bool(s.followed_by),
      followedByViewer: bool(s.following),
      hasStory: hasStory(node.latest_reel_media, nowMs),
    };
  });
  const username = req.source.username ?? req.cursor?.username;
  return { ok: true, source: { igUserId: sourceId }, candidates, nextCursor: next ? encodeCursor(sourceId, username, next) : null, exhausted: next === null };
}

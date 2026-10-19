/**
 * Friendship status for up to 25 users, read as an org's own account: does each
 * user follow the account, and does the account follow them. HyperScale uses it
 * for follow-back checks (design: hyperscale#497, section 4). One call,
 * `POST /api/v1/friendships/show_many/`, the same read the follower harvest
 * makes, run inside withAccountBrowser's page.
 *
 * A status Instagram does not give as a plain boolean is UNREADABLE for the
 * whole call, never `false`: a wrong "not following back" would unfollow someone.
 */

import { IG_ID, igProblem, igRequest, type IgCode } from "./instagram-web.js";

export const MAX_FRIENDSHIP_IDS = 25;

export interface FriendshipStatus { igUserId: string; followsViewer: boolean; followedByViewer: boolean }

/** Validate `{ igUserIds: string[] }` (1-25, deduped); a string is the 400 message. */
export function parseFriendshipBody(body: unknown): string[] | string {
  const ids = ((body ?? {}) as { igUserIds?: unknown }).igUserIds;
  if (!Array.isArray(ids) || ids.length === 0) return "igUserIds needs 1-25 Instagram ids";
  if (!ids.every((id) => typeof id === "string" && IG_ID.test(id))) return "igUserIds must be numeric Instagram ids";
  const unique = [...new Set(ids as string[])];
  if (unique.length > MAX_FRIENDSHIP_IDS) return "igUserIds takes at most 25 ids";
  return unique;
}

export async function readFriendships(page: unknown, ids: string[]):
  Promise<{ ok: true; statuses: FriendshipStatus[] } | { ok: false; code: IgCode }> {
  const res = await igRequest(page, { method: "POST", path: "/api/v1/friendships/show_many/", form: { user_ids: ids.join(",") } });
  const problem = igProblem(res);
  if (problem) return { ok: false, code: problem };
  const map = (res.json as { friendship_statuses?: unknown }).friendship_statuses;
  if (!map || typeof map !== "object") return { ok: false, code: "UNREADABLE" };
  const statuses: FriendshipStatus[] = [];
  for (const id of ids) {
    const s = (map as Record<string, { following?: unknown; followed_by?: unknown } | undefined>)[id];
    if (typeof s?.followed_by !== "boolean" || typeof s.following !== "boolean") return { ok: false, code: "UNREADABLE" };
    statuses.push({ igUserId: id, followsViewer: s.followed_by, followedByViewer: s.following });
  }
  return { ok: true, statuses };
}

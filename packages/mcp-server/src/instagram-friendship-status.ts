/**
 * Friendship status for up to two users, read as an org's own account: does each
 * user follow the account, and does the account follow them. HyperScale uses it
 * for follow-back checks (design: hyperscale#497, section 4). Each id uses
 * `GET /api/v1/friendships/show/{id}/`, run inside withAccountBrowser's page.
 * The batch POST now answers HTML200 on the authenticated web session. Read
 * each validated id once and stop on any refusal; never infer a missing flag.
 *
 * A status Instagram does not give as a plain boolean is UNREADABLE for the
 * whole call, never `false`: a wrong "not following back" would unfollow someone.
 */

import { IG_ID, igProblem, igRequest, type IgCode } from "./instagram-web.js";

// Each id is a separately paced upstream request. Keep a batch inside the
// caller's 45-second deadline instead of waiting minutes behind a large batch.
export const MAX_FRIENDSHIP_IDS = 2;

export interface FriendshipStatus { igUserId: string; followsViewer: boolean; followedByViewer: boolean }

/** Validate `{ igUserIds: string[] }` (1-2, deduped); a string is the 400 message. */
export function parseFriendshipBody(body: unknown): string[] | string {
  const ids = ((body ?? {}) as { igUserIds?: unknown }).igUserIds;
  if (!Array.isArray(ids) || ids.length === 0) return "igUserIds needs 1-2 Instagram ids";
  if (!ids.every((id) => typeof id === "string" && IG_ID.test(id))) return "igUserIds must be numeric Instagram ids";
  const unique = [...new Set(ids as string[])];
  if (unique.length > MAX_FRIENDSHIP_IDS) return "igUserIds takes at most 2 ids";
  return unique;
}

export async function readFriendships(page: unknown, ids: string[]):
  Promise<{ ok: true; statuses: FriendshipStatus[] } | { ok: false; code: IgCode }> {
  const statuses: FriendshipStatus[] = [];
  for (const id of ids) {
    const res = await igRequest(page, { method: "GET", path: `/api/v1/friendships/show/${id}/` });
    const problem = igProblem(res);
    if (problem) return { ok: false, code: problem };
    const s = res.json as { following?: unknown; followed_by?: unknown } | null;
    if (typeof s?.followed_by !== "boolean" || typeof s.following !== "boolean") return { ok: false, code: "UNREADABLE" };
    statuses.push({ igUserId: id, followsViewer: s.followed_by, followedByViewer: s.following });
  }
  return { ok: true, statuses };
}

/**
 * DM replies, read as an org's own account: which of up to 20 people have written to it
 * in a one-to-one thread, and when they last did. HyperScale checks this before a
 * campaign follow-up so nobody who answered gets another message. It reads the same
 * `direct_v2/inbox` the DM executor's preflight uses, inside withAccountBrowser's page.
 *
 * An inbox Instagram does not answer in the expected shape is UNREADABLE for the whole
 * call, never an empty list: a wrong "no reply" would message someone who already did.
 */

import { IG_ID, igProblem, igRequest, type IgCode } from "./instagram-web.js";

/** The inbox page holds the 20 most recent threads; a reply moves its thread to the top. */
export const MAX_REPLY_IDS = 20;
const INBOX_PATH = "/api/v1/direct_v2/inbox/?limit=20";

export interface DmReply { igUserId: string; lastInboundAt: string }

/** Validate `{ igUserIds: string[] }` (1-20, deduped); a string is the 400 message. */
export function parseRepliesBody(body: unknown): string[] | string {
  const ids = ((body ?? {}) as { igUserIds?: unknown }).igUserIds;
  if (!Array.isArray(ids) || ids.length === 0) return `igUserIds needs 1-${MAX_REPLY_IDS} Instagram ids`;
  if (!ids.every((id) => typeof id === "string" && IG_ID.test(id))) return "igUserIds must be numeric Instagram ids";
  const unique = [...new Set(ids as string[])];
  if (unique.length > MAX_REPLY_IDS) return `igUserIds takes at most ${MAX_REPLY_IDS} ids`;
  return unique;
}

type Item = { user_id?: unknown; timestamp?: unknown };
type Thread = { is_group?: unknown; users?: Array<{ pk?: unknown }>; items?: Item[] };

export async function readReplies(page: unknown, ids: string[]):
  Promise<{ ok: true; replies: DmReply[] } | { ok: false; code: IgCode }> {
  const res = await igRequest(page, { method: "GET", path: INBOX_PATH });
  const problem = igProblem(res);
  if (problem) return { ok: false, code: problem };
  const body = res.json as { inbox?: { threads?: unknown } } | null;
  const threads = body?.inbox?.threads;
  if (!Array.isArray(threads)) return { ok: false, code: "UNREADABLE" };

  const wanted = new Set(ids);
  const latest = new Map<string, number>();
  for (const t of threads as Thread[]) {
    if (t?.is_group !== false || !Array.isArray(t.users) || t.users.length !== 1) continue;
    const pk = String(t.users[0]?.pk);
    if (!wanted.has(pk) || !Array.isArray(t.items)) continue;
    for (const item of t.items) {
      if (String(item?.user_id) !== pk) continue;
      const micros = Number(item.timestamp);
      if (!Number.isFinite(micros)) return { ok: false, code: "UNREADABLE" };
      latest.set(pk, Math.max(latest.get(pk) ?? 0, micros));
    }
  }
  const replies = ids
    .filter((id) => latest.has(id))
    .map((id) => ({ igUserId: id, lastInboundAt: new Date(latest.get(id)! / 1000).toISOString() }));
  return { ok: true, replies };
}

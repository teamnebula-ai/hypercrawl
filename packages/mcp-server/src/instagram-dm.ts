/**
 * dm as an org's own account (design: hyperscale#497, H11; decision 6.1:
 * Instagram DMs leave through the same exit as engagement). EngageMate's
 * proven direct_v2 transport, made from inside the account's page:
 *
 *  1. preflight: the inbox must name this account as its viewer, or nothing
 *     is sent (and the key is released);
 *  2. send: `direct_v2/threads/broadcast/text/` once, which must answer with
 *     an item id and a thread id;
 *  3. readback: the thread must be one-to-one with the recipient and hold that
 *     exact item, from this account, with this text.
 *
 * Anything short of the readback after the send is UNCERTAIN, never resent.
 */

import { randomUUID } from "node:crypto";
import type { ActionOutcome, ActionType } from "./instagram-actions.js";
import { executor, type Browse, type Write } from "./instagram-executors.js";
import { igProblem, igRequest } from "./instagram-web.js";

const NUMERIC = /^[0-9]{1,100}$/;
const UNCERTAIN: ActionOutcome = { ok: false, status: "uncertain", code: "UNCERTAIN", retryable: false };
const failed = (code: string, extra: Partial<ActionOutcome> = {}): ActionOutcome => ({ ok: false, status: "failed", code, retryable: false, ...extra });

/** EngageMate's `verified_thread_item`: this exact message, one-to-one with the recipient. */
export function verifiedThreadItem(payload: unknown, m: { threadId: string; itemId: string; sender: string; recipient: string; text: string }): boolean {
  const thread = (payload as { status?: unknown; thread?: Record<string, unknown> } | null)?.thread;
  if ((payload as { status?: unknown }).status !== "ok" || !thread || String(thread.thread_id) !== m.threadId || thread.is_group !== false) return false;
  const users = thread.users as Array<{ pk?: unknown }> | undefined;
  if (!Array.isArray(users) || users.length !== 1 || String(users[0]?.pk) !== m.recipient) return false;
  return Array.isArray(thread.items) && (thread.items as Array<Record<string, unknown>>).some((item) =>
    item?.item_id === m.itemId && String(item.user_id) === m.sender && (
      (item.item_type === "text" && item.text === m.text) ||
      (item.item_type === "link" && (item.link as { text?: unknown } | undefined)?.text === m.text)));
}

const dmWrite: Write = async (page, action, fired, account) => {
  const recipient = action.target.igUserId!;
  const text = action.text!;
  const inbox = await igRequest(page, { method: "GET", path: "/api/v1/direct_v2/inbox/?limit=1" });
  const refused = igProblem(inbox);
  if (refused) return failed(refused, { notAttempted: true });
  const viewer = (inbox.json as { viewer?: { pk?: unknown } }).viewer;
  if (viewer?.pk === undefined || !NUMERIC.test(String(viewer.pk))) return failed("UNREADABLE", { notAttempted: true });
  const sender = String(viewer.pk);
  // A session that is not this account's own login must never send as it.
  if (account.platformUserId && account.platformUserId !== sender) return failed("LOGIN_REQUIRED", { notAttempted: true });

  const context = randomUUID();
  fired();
  const res = await igRequest(page, { method: "POST", path: "/api/v1/direct_v2/threads/broadcast/text/", form: {
    recipient_users: JSON.stringify([[recipient]]), text, action: "send_item", client_context: context, mutation_token: context,
  } });
  const problem = igProblem(res);
  if (problem && problem !== "UNREADABLE") return failed(problem);
  const payload = (res.json as { payload?: { item_id?: unknown; thread_id?: unknown } } | null)?.payload;
  const itemId = payload?.item_id;
  const threadId = payload?.thread_id;
  if (problem || typeof itemId !== "string" || !NUMERIC.test(itemId) || typeof threadId !== "string" || !NUMERIC.test(threadId)) return UNCERTAIN;

  const thread = await igRequest(page, { method: "GET", path: `/api/v1/direct_v2/threads/${threadId}/?limit=20` });
  if (!verifiedThreadItem(thread.json, { threadId, itemId, sender, recipient, text })) return UNCERTAIN;
  return { ok: true, status: "confirmed", receipt: { mutation: "direct_v2/threads/broadcast/text", at: new Date().toISOString(), itemId, threadId } };
};

export function dmActions(browse: Browse): Partial<Record<ActionType, ReturnType<typeof executor>>> {
  return { dm: executor(browse, dmWrite) };
}

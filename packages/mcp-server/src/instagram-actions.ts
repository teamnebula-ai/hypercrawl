/**
 * Instagram actions as one org-dedicated account, made safe to retry (design:
 * hyperscale#497, sections 4.1-4.2). Every POST carries an Idempotency-Key:
 * the first request reserves it, a repeat returns the stored response without
 * touching Instagram, and a repeat with a different body is 422. A write that
 * throws is stored as UNCERTAIN and never retried. A per-account daily
 * backstop (HYPERCRAWL_INSTAGRAM_DAILY_CEILING, default 1000) stops a runaway
 * caller even if its own caps fail.
 *
 * The executors (story_like, follow, ...) arrive in later PRs; an action
 * without one answers 501 and stores nothing.
 */

import { createHash } from "node:crypto";
import type { ActionReceipt, OrgAccount } from "@hypercrawl/registry";
import type { RestResponse } from "./rest-facade.js";

export const ACTION_TYPES = ["story_view", "story_like", "story_reply", "follow", "unfollow", "dm"] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

export interface ActionRequest {
  type: ActionType;
  target: { igUserId?: string; username?: string };
  storyId?: string;
  text?: string;
}

/** The section 4.1 envelope. Instagram outcomes are 200 with `ok` and `code`. */
export interface ActionOutcome {
  ok: boolean;
  status: "confirmed" | "skipped" | "uncertain" | "failed";
  code?: string;
  retryable?: boolean;
  retryAfterSec?: number;
  receipt?: unknown;
  /**
   * Refused before anything reached Instagram (busy, cooling, logged out, no
   * exit). The key is released instead of stored, so a retry can still run.
   * Never sent to the caller.
   */
  notAttempted?: boolean;
}

export type ActionExecutor = (tenantId: string, account: OrgAccount, action: ActionRequest) => Promise<ActionOutcome>;

export interface ReceiptStoreLike {
  get(tenantId: string, key: string): Promise<ActionReceipt | null>;
  reserve(input: { tenantId: string; accountId: string; key: string; requestHash: string; action: string; target: string }): Promise<boolean>;
  finish(tenantId: string, key: string, out: { status: string; code?: string; response: unknown }): Promise<void>;
  release(tenantId: string, key: string): Promise<number>;
  countSince(tenantId: string, accountId: string, since: Date): Promise<number>;
}

export interface ActionDeps {
  receipts: ReceiptStoreLike;
  executors: Partial<Record<ActionType, ActionExecutor>>;
  now?: () => number;
}

const KEY = /^[A-Za-z0-9:_.-]{1,200}$/;
const fail = (status: number, error: string, code: string): RestResponse => ({ status, json: { error, code } });

function parse(body: unknown): ActionRequest | string {
  const b = (body ?? {}) as Record<string, unknown>;
  const t = (b.target ?? {}) as Record<string, unknown>;
  if (!ACTION_TYPES.includes(b.type as ActionType)) return `type must be one of ${ACTION_TYPES.join(", ")}`;
  if (typeof t.igUserId !== "string" && typeof t.username !== "string") return "target needs igUserId or username";
  for (const f of ["storyId", "text"]) if (b[f] !== undefined && typeof b[f] !== "string") return `${f} must be a string`;
  if (String(b.type).startsWith("story_") && !/^[1-9][0-9]{0,31}$/.test(String(b.storyId ?? ""))) {
    return "Story actions need storyId, the numeric media id from /stories";
  }
  if ((b.type === "follow" || b.type === "unfollow") && typeof t.username !== "string") {
    return "follow and unfollow need target.username to open the profile";
  }
  if (b.type === "story_reply" || b.type === "dm") {
    // A line break would be typed as Enter and could send a partial message.
    const text = typeof b.text === "string" ? b.text : "";
    if (!text.trim() || /[\u0000-\u001f\u007f]/.test(text)) return "text is required, on one line";
    if (b.type === "story_reply" && [...text].length > 200) return "a Story reply is at most 200 characters";
    if (b.type === "dm" && [...text].length > 1000) return "a DM is at most 1000 characters";
  }
  if (b.type === "dm" && !/^[1-9][0-9]{0,31}$/.test(String(t.igUserId ?? ""))) {
    return "dm needs target.igUserId, the recipient's numeric Instagram id";
  }
  return {
    type: b.type as ActionType,
    target: { ...(typeof t.igUserId === "string" ? { igUserId: t.igUserId } : {}), ...(typeof t.username === "string" ? { username: t.username } : {}) },
    ...(typeof b.storyId === "string" ? { storyId: b.storyId } : {}),
    ...(typeof b.text === "string" ? { text: b.text } : {}),
  };
}

/** The stored response for a known key, or the reason it cannot be replayed. */
function replay(receipt: ActionReceipt, requestHash: string): RestResponse {
  if (receipt.requestHash !== requestHash) return fail(422, "this Idempotency-Key was used with a different request", "IDEMPOTENCY_MISMATCH");
  if (receipt.status === "pending") return fail(409, "this Idempotency-Key is still running", "IN_PROGRESS");
  return { status: 200, json: receipt.response };
}

export async function handleAction(
  req: { headers: Record<string, string | undefined>; body: unknown },
  account: OrgAccount, tenantId: string, env: Record<string, string | undefined>, deps: ActionDeps,
): Promise<RestResponse> {
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !KEY.test(key)) return fail(400, "an Idempotency-Key header (1-200 of A-Z a-z 0-9 : _ . -) is required", "BAD_REQUEST");
  const action = parse(req.body);
  if (typeof action === "string") return fail(400, action, "BAD_REQUEST");
  const requestHash = createHash("sha256").update(JSON.stringify([account.id, action.type, action.target, action.storyId ?? null, action.text ?? null])).digest("hex");

  const existing = await deps.receipts.get(tenantId, key);
  if (existing) return existing.accountId === account.id ? replay(existing, requestHash) : fail(422, "this Idempotency-Key belongs to another account", "IDEMPOTENCY_MISMATCH");
  const executor = deps.executors[action.type];
  if (!executor) return fail(501, `${action.type} is not available on this server yet`, "ACTION_NOT_IMPLEMENTED");

  const ceiling = Number(env.HYPERCRAWL_INSTAGRAM_DAILY_CEILING ?? "1000");
  if (!Number.isInteger(ceiling) || ceiling < 1) return fail(503, "HYPERCRAWL_INSTAGRAM_DAILY_CEILING must be a positive integer", "ACTIONS_DISABLED");
  const dayStart = new Date(Math.floor((deps.now ?? Date.now)() / 86_400_000) * 86_400_000);
  if ((await deps.receipts.countSince(tenantId, account.id, dayStart)) >= ceiling) {
    return { status: 200, json: { ok: false, status: "failed", code: "ACCOUNT_CAP", retryable: false } };
  }

  const target = action.target.igUserId ?? action.target.username!;
  if (!(await deps.receipts.reserve({ tenantId, accountId: account.id, key, requestHash, action: action.type, target }))) {
    const raced = await deps.receipts.get(tenantId, key);
    return raced ? replay(raced, requestHash) : fail(409, "this Idempotency-Key is still running", "IN_PROGRESS");
  }
  let outcome: ActionOutcome;
  try {
    outcome = await executor(tenantId, account, action);
  } catch (err) {
    // The write may have reached Instagram. Never fire it again for this key.
    console.error(`instagram action ${action.type}: no confirmed outcome`, err);
    outcome = { ok: false, status: "uncertain", code: "UNCERTAIN", retryable: false };
  }
  if (outcome.notAttempted) {
    const { notAttempted: _, ...refused } = outcome;
    await deps.receipts.release(tenantId, key);
    return { status: refused.code === "ACCOUNT_BUSY" ? 409 : 200, json: refused };
  }
  await deps.receipts.finish(tenantId, key, { status: outcome.status, ...(outcome.code ? { code: outcome.code } : {}), response: outcome });
  return { status: 200, json: outcome };
}

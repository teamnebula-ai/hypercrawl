/**
 * follow and unfollow as an org's own account (design: hyperscale#497, H10),
 * EngageMate's flow: read the relationship first (web_profile_info), open the
 * profile, click its header's own Follow control (or Following, then Unfollow
 * in the dialog), and count the write only on Instagram's friendship receipt
 * (`xdt_create_friendship` / `xdt_destroy_friendship`) naming this exact user,
 * with the expected `following` state and no pending request.
 *
 * A relationship that already holds is ALREADY_DONE with nothing sent. A
 * private profile is skipped: a follow there is a request, not a follow.
 */

import type { ActionOutcome, ActionType } from "./instagram-actions.js";
import { executor, type Browse, type Write } from "./instagram-executors.js";
import { clickOne, receipt, watch, type ViewerPage } from "./instagram-story-actions.js";
import { IG_ORIGIN, lookupUser, prepareInstagramInteraction } from "./instagram-web.js";

const FRIENDSHIP = {
  follow: { root: "xdt_create_friendship", mutation: "usePolarisFollowMutation", control: "Follow" },
  unfollow: { root: "xdt_destroy_friendship", mutation: "usePolarisUnfollowMutation", control: "Following" },
} as const;
const HEADER = 'main header button, main header [role="button"]';
const DIALOG = '[role="dialog"] button, [role="dialog"] [role="button"]';

/** Every node naming a user id must name this one; no errors, no `success: false`. */
function agrees(node: unknown, ownerId: string, depth = 0): boolean {
  if (depth > 8 || node === null || typeof node !== "object") return true;
  const o = node as Record<string, unknown>;
  if (o.errors || o.error || o.success === false) return false;
  for (const k of ["pk", "owner_id", "target_user_id"]) if (k in o && String(o[k]) !== ownerId) return false;
  return Object.values(o).every((v) => agrees(v, ownerId, depth + 1));
}

export function friendshipMatches(json: unknown, kind: "follow" | "unfollow", handle: string, ownerId: string): boolean {
  const data = (json as { data?: Record<string, Record<string, unknown>> } | null)?.data;
  const r = data?.[FRIENDSHIP[kind].root];
  if (!data || Object.keys(data).length !== 1 || !r || r.username !== handle) return false;
  if (typeof r.id === "string" && r.id !== ownerId) return false;
  const fs = r.friendship_status as { following?: unknown; outgoing_request?: unknown } | undefined;
  return fs?.following === (kind === "follow") && fs.outgoing_request === false && agrees(json, ownerId);
}

/** Poll for a control to render, then insist on exactly one. */
async function control(p: ViewerPage, selector: string, text: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  let n = 0;
  while ((n = await p.evaluate(clickOne, { selector, text, exact: true, click: false })) === 0 && Date.now() < end) {
    await new Promise((res) => setTimeout(res, 50));
  }
  return n === 1;
}

const failed = (code: string, extra: Partial<ActionOutcome> = {}): ActionOutcome => ({ ok: false, status: "failed", code, retryable: false, ...extra });

function friendshipWrite(kind: "follow" | "unfollow", ms: number): Write {
  return async (page, action, fired) => {
    const handle = action.target.username!;
    const user = await lookupUser(page, handle);
    if (!user.ok) return user.code === "TARGET_UNAVAILABLE" ? failed(user.code, { status: "skipped" }) : failed(user.code, { notAttempted: true });
    if (action.target.igUserId && user.id !== action.target.igUserId) return failed("TARGET_UNAVAILABLE", { status: "skipped" });
    if (user.followedByViewer === (kind === "follow")) return { ok: true, status: "confirmed", code: "ALREADY_DONE", receipt: null };
    if (kind === "follow" && user.isPrivate) return failed("TARGET_UNAVAILABLE", { status: "skipped" });

    const p = page as ViewerPage;
    const net = watch(p);
    try {
      await prepareInstagramInteraction(p);
      await p.goto(`${IG_ORIGIN}/${handle}/`, { waitUntil: "domcontentloaded", timeout: 60_000 });
      if (!(await control(p, HEADER, FRIENDSHIP[kind].control, ms))) return failed("UNREADABLE", { notAttempted: true });
      let target = HEADER;
      let text: string = FRIENDSHIP[kind].control;
      if (kind === "unfollow") {
        // Opening the confirmation sends nothing; Unfollow inside it does.
        await p.evaluate(clickOne, { selector: HEADER, text, exact: true });
        target = DIALOG;
        text = "Unfollow";
        if (!(await control(p, DIALOG, text, ms))) return failed("UNREADABLE", { notAttempted: true });
      }
      const from = net.seen.length;
      fired();
      if ((await p.evaluate(clickOne, { selector: target, text, exact: true })) !== 1) return failed("UNREADABLE");
      const out = await receipt(net.seen, from, (j) => friendshipMatches(j, kind, handle, user.id), ms);
      if (out === "ok") return { ok: true, status: "confirmed", receipt: { mutation: FRIENDSHIP[kind].mutation, at: new Date().toISOString() } };
      return out ? failed(out) : { ok: false, status: "uncertain", code: "UNCERTAIN", retryable: false };
    } finally {
      net.stop();
    }
  };
}

export function friendshipActions(browse: Browse, opts: { receiptMs?: number } = {}): Partial<Record<ActionType, ReturnType<typeof executor>>> {
  const ms = opts.receiptMs ?? 20_000;
  return { follow: executor(browse, friendshipWrite("follow", ms)), unfollow: executor(browse, friendshipWrite("unfollow", ms)) };
}

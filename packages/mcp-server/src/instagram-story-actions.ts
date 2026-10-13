/**
 * story_view and story_like as an org's own account (design: hyperscale#497,
 * H8). EngageMate's proven flow, not a guessed API: open the Story in
 * Instagram's own viewer (which fires the page's Seen mutation), then for a
 * like click the one visible Like control. Each write counts only when
 * Instagram's receipt for it comes back, matched on the GraphQL root and type
 * EngageMate measured and on this Story's media id. No receipt is UNCERTAIN.
 *
 * Before anything is sent, a read-only reel check (fetchReel) skips a Story
 * that is gone and answers ALREADY_DONE for one already seen or liked.
 */

import type { ActionOutcome, ActionType } from "./instagram-actions.js";
import { executor, type Browse, type Write } from "./instagram-executors.js";
import { fetchReel } from "./instagram-stories.js";
import { IG_HANDLE, IG_ORIGIN, igProblem } from "./instagram-web.js";

/** Instagram's own receipts (EngageMate `_RECEIPT_SCHEMAS`, measured 2026-09-13). */
export const RECEIPTS = {
  seen: { root: "xdt_mark_story_reel_seen", type: "XDTMarkSeenResponse", mutation: "PolarisStoriesV3SeenMutation" },
  like: { root: "xig_send_story_like", type: "XIGSendStoryLikeResponsePayload", mutation: "usePolarisStoriesV4LikeMutationLikeMutation" },
} as const;

export interface StoryActionOptions { receiptMs?: number; gateMs?: number }

interface NetResponse { url(): string; status(): number; request(): { method(): string }; text(): Promise<string> }
interface ViewerPage {
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  on(event: "response", fn: (r: NetResponse) => void): unknown;
  off(event: "response", fn: (r: NetResponse) => void): unknown;
  evaluate<A, R>(fn: (arg: A) => Promise<R>, arg: A): Promise<R>;
}

type Seen = { status: number; json: unknown };
const RESTRICTIONS = new Set(["RATE_LIMITED", "LOGIN_REQUIRED", "CHALLENGE", "CHECKPOINT"]);

/** A login, challenge or rate-limit signal in a GraphQL answer, top level or in `errors`. */
export function restriction(r: Seen): string | null {
  const errors = (r.json as { errors?: unknown } | null)?.errors;
  for (const res of [r, ...(Array.isArray(errors) ? errors.map((e) => ({ status: 200, json: e })) : [])]) {
    const code = igProblem(res);
    if (code && RESTRICTIONS.has(code)) return code;
  }
  return null;
}

/** Every node naming a media id must name this Story; no errors, no `success: false`. */
function agrees(node: unknown, storyId: string, depth = 0): boolean {
  if (depth > 8 || node === null || typeof node !== "object") return true;
  const o = node as Record<string, unknown>;
  if (o.errors || o.error || o.success === false) return false;
  for (const k of ["media_id", "reelMediaId"]) if (k in o && String(o[k]) !== storyId) return false;
  return Object.values(o).every((v) => agrees(v, storyId, depth + 1));
}

export function receiptMatches(json: unknown, which: keyof typeof RECEIPTS, storyId: string): boolean {
  const data = (json as { data?: Record<string, { __typename?: unknown }> } | null)?.data;
  const want = RECEIPTS[which];
  return !!data && Object.keys(data).length === 1 && data[want.root]?.__typename === want.type && agrees(json, storyId);
}

/** Collect the page's GraphQL answers from the moment it is armed. */
function watch(page: ViewerPage) {
  const seen: Seen[] = [];
  const on = (r: NetResponse) => {
    if (r.request().method() !== "POST" || !/\/(api\/graphql|graphql\/query)\/?$/.test(new URL(r.url()).pathname)) return;
    r.text().then((t) => { let json: unknown = null; try { json = JSON.parse(t); } catch { /* not JSON */ } seen.push({ status: r.status(), json }); }, () => {});
  };
  page.on("response", on);
  return { seen, stop: () => page.off("response", on) };
}

/** Wait for this Story's receipt from `from` on; a restriction wins. Null on timeout. */
async function receipt(seen: Seen[], from: number, which: keyof typeof RECEIPTS, storyId: string, ms: number): Promise<string | null> {
  const end = Date.now() + ms;
  for (;;) {
    for (const r of seen.slice(from)) {
      const stop = restriction(r);
      if (stop) return stop;
      if (receiptMatches(r.json, which, storyId)) return "ok";
    }
    if (Date.now() >= end) return null;
    await new Promise((res) => setTimeout(res, 25));
  }
}

/** In the page: click the single visible match (optionally by text). Returns how many matched. */
async function clickOne(arg: { selector: string; text?: string }): Promise<number> {
  type El = { textContent: string | null; getBoundingClientRect(): { width: number; height: number }; closest(s: string): El | null; click(): void };
  const doc = (globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<El> } }).document;
  const hits = Array.from(doc.querySelectorAll(arg.selector)).filter((el) => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && (!arg.text || (el.textContent ?? "").includes(arg.text));
  });
  if (hits.length === 1) (hits[0]!.closest('button, [role="button"]') ?? hits[0]!).click();
  return hits.length;
}

const failed = (code: string, extra: Partial<ActionOutcome> = {}): ActionOutcome => ({ ok: false, status: "failed", code, retryable: false, ...extra });
const confirmed = (which: keyof typeof RECEIPTS): ActionOutcome => ({ ok: true, status: "confirmed", receipt: { mutation: RECEIPTS[which].mutation, at: new Date().toISOString() } });
const ALREADY: ActionOutcome = { ok: true, status: "confirmed", code: "ALREADY_DONE", receipt: null };

function storyWrite(kind: "view" | "like", opts: Required<StoryActionOptions>): Write {
  return async (page, action, fired) => {
    const storyId = action.storyId!;
    const reel = await fetchReel(page, action.target);
    if (!reel.ok) return reel.code === "TARGET_UNAVAILABLE" ? failed(reel.code, { status: "skipped" }) : failed(reel.code, { notAttempted: true });
    const item = reel.items.find((i) => i.storyId === storyId);
    if (!item) return failed("TARGET_UNAVAILABLE", { status: "skipped" });
    if (kind === "view" ? item.seen === true : item.liked === true) return ALREADY;
    const handle = reel.target.username;
    if (!handle || !IG_HANDLE.test(handle)) return failed("UNREADABLE", { notAttempted: true });

    const p = page as ViewerPage;
    const net = watch(p);
    try {
      fired(); // Opening the viewer is the view.
      await p.goto(`${IG_ORIGIN}/stories/${handle}/${storyId}/`, { waitUntil: "domcontentloaded", timeout: 60_000 });
      let seen = await receipt(net.seen, 0, "seen", storyId, opts.gateMs);
      if (!seen && (await p.evaluate(clickOne, { selector: 'button, [role="button"]', text: "View story" })) === 1) {
        seen = await receipt(net.seen, 0, "seen", storyId, opts.receiptMs);
      } else if (!seen) {
        seen = await receipt(net.seen, 0, "seen", storyId, opts.receiptMs - opts.gateMs);
      }
      if (seen && seen !== "ok") return failed(seen);
      if (kind === "view") return seen ? confirmed("seen") : { ok: false, status: "uncertain", code: "UNCERTAIN", retryable: false };
      // A like needs the viewer open on this Story; without it nothing was liked.
      if (!seen) return failed("UNREADABLE");
      const from = net.seen.length;
      if ((await p.evaluate(clickOne, { selector: 'svg[aria-label="Like"]' })) !== 1) return failed("UNREADABLE");
      const liked = await receipt(net.seen, from, "like", storyId, opts.receiptMs);
      if (liked === "ok") return confirmed("like");
      return liked ? failed(liked) : { ok: false, status: "uncertain", code: "UNCERTAIN", retryable: false };
    } finally {
      net.stop();
    }
  };
}

export function storyActions(browse: Browse, opts: StoryActionOptions = {}): Partial<Record<ActionType, ReturnType<typeof executor>>> {
  const o = { receiptMs: opts.receiptMs ?? 20_000, gateMs: opts.gateMs ?? 4_000 };
  return { story_view: executor(browse, storyWrite("view", o)), story_like: executor(browse, storyWrite("like", o)) };
}

/**
 * A target's live Stories, read as an org's own account WITHOUT marking them
 * seen (design: hyperscale#497, H7). Instagram's web app marks a Story seen
 * only when its viewer opens it; this module never opens the viewer. It makes
 * GET reads only (`feed/reels_media`), through `readOnly`, which refuses any
 * other method, so no code path here can send a Seen mutation.
 *
 * `fetchReel` keeps the raw fields (owner, taken_at, has_liked) the Story
 * actions need to check state before they write.
 */

import { IG_HANDLE, IG_ID, igProblem, igRequest, lookupUser, type IgCode, type IgResponse } from "./instagram-web.js";

export interface StoryTarget { igUserId?: string; username?: string }

export interface Story {
  storyId: string;
  mediaType: "image" | "video" | "carousel" | "unknown";
  takenAt: string;
  seen: boolean | null;
  caption: string | null;
  accessibilityCaption: string | null;
  stickerText: string | null;
}

export interface RawStory { storyId: string; takenAt: number; seen: boolean | null; liked: boolean | null; node: Record<string, unknown> }

export type ReelOutcome =
  | { ok: true; target: { igUserId: string; username: string | null }; items: RawStory[] }
  | { ok: false; code: IgCode };

/** Validate `{ target: { igUserId | username } }`; a string is the 400 message. */
export function parseTarget(body: unknown): StoryTarget | string {
  const t = ((body ?? {}) as { target?: Record<string, unknown> }).target ?? {};
  const igUserId = typeof t.igUserId === "string" ? t.igUserId : undefined;
  const username = typeof t.username === "string" ? t.username.toLowerCase() : undefined;
  if (igUserId !== undefined && !IG_ID.test(igUserId)) return "target.igUserId must be a numeric Instagram id";
  if (username !== undefined && !IG_HANDLE.test(username)) return "target.username is not an Instagram handle";
  if (!igUserId && !username) return "target needs igUserId or username";
  return { ...(igUserId ? { igUserId } : {}), ...(username ? { username } : {}) };
}

/** GET only. A Story read must never be able to write, Seen included. */
function readOnly(page: unknown, path: string): Promise<IgResponse> {
  return igRequest(page, { method: "GET", path });
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Question, poll, quiz and slider prompts and hashtags: the Story's own words. */
function stickerText(node: Record<string, unknown>): string | null {
  const pick = (key: string, inner: string, field: string) =>
    (Array.isArray(node[key]) ? (node[key] as Array<Record<string, Record<string, unknown>>>) : []).map((s) => text(s?.[inner]?.[field]));
  const words = [
    ...pick("story_polls", "poll_sticker", "question"), ...pick("story_questions", "question_sticker", "question"),
    ...pick("story_quizs", "quiz_sticker", "question"), ...pick("story_sliders", "slider_sticker", "question"),
    ...pick("story_hashtags", "hashtag", "name").map((h) => (h ? `#${h}` : null)),
  ].filter((w): w is string => !!w);
  return words.length ? words.join(" | ") : null;
}

/** The target's reel with raw items; an empty list only when Instagram says there is none. */
export async function fetchReel(page: unknown, target: StoryTarget): Promise<ReelOutcome> {
  let id = target.igUserId;
  if (!id) {
    const user = await lookupUser(page, target.username!);
    if (!user.ok) return user;
    id = user.id;
  }
  const res = await readOnly(page, `/api/v1/feed/reels_media/?reel_ids=${id}`);
  const problem = igProblem(res);
  if (problem) return { ok: false, code: problem };
  const reels = (res.json as { reels?: Record<string, Record<string, unknown>> }).reels;
  if (!reels || typeof reels !== "object") return { ok: false, code: "UNREADABLE" };
  const reel = reels[id];
  if (!reel) return { ok: true, target: { igUserId: id, username: target.username ?? null }, items: [] };
  const owner = (reel.user ?? {}) as { pk?: unknown; username?: unknown };
  if (owner.pk !== undefined && String(owner.pk) !== id) return { ok: false, code: "UNREADABLE" };
  if (!Array.isArray(reel.items)) return { ok: false, code: "UNREADABLE" };
  const seenAt = typeof reel.seen === "number" ? reel.seen : null;
  const items: RawStory[] = [];
  for (const node of reel.items as Array<Record<string, unknown>>) {
    const storyId = String(node?.pk ?? "");
    if (!IG_ID.test(storyId) || typeof node.taken_at !== "number") return { ok: false, code: "UNREADABLE" };
    items.push({
      storyId, takenAt: node.taken_at, node,
      seen: seenAt === null ? null : node.taken_at <= seenAt,
      liked: typeof node.has_liked === "boolean" ? node.has_liked : null,
    });
  }
  return { ok: true, target: { igUserId: id, username: typeof owner.username === "string" ? owner.username : target.username ?? null }, items };
}

const MEDIA: Record<number, Story["mediaType"]> = { 1: "image", 2: "video", 8: "carousel" };

/** The public read: each live Story with its seen state and text signals. */
export async function readStories(page: unknown, target: StoryTarget):
  Promise<{ ok: true; target: { igUserId: string; username: string | null }; stories: Story[] } | { ok: false; code: IgCode }> {
  const reel = await fetchReel(page, target);
  if (!reel.ok) return reel;
  return {
    ok: true, target: reel.target,
    stories: reel.items.map(({ storyId, takenAt, seen, node }) => ({
      storyId, mediaType: MEDIA[node.media_type as number] ?? "unknown", takenAt: new Date(takenAt * 1000).toISOString(), seen,
      caption: text((node.caption as { text?: unknown } | null)?.text), accessibilityCaption: text(node.accessibility_caption),
      stickerText: stickerText(node),
    })),
  };
}

/**
 * A target's live Stories, read as an org's own account WITHOUT marking them
 * seen (design: hyperscale#497, H7). Instagram's web app marks a Story seen
 * only when its viewer opens it; this module never opens the viewer. It makes
 * GET reads only (the read-only reels GraphQL query), through `readOnly`, which refuses any
 * other method, so no code path here can send a Seen mutation.
 *
 * `fetchReel` normalizes the owner, timestamp and optional seen/like evidence
 * the Story actions check before they write.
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
  // The authenticated web REST reels_media route now returns HTTP500. This
  // fixed read-only query returns the web Story shape without opening its viewer.
  const variables = encodeURIComponent(JSON.stringify({ reel_ids: [id], precomposed_overlay: false }));
  const res = await readOnly(page, `/graphql/query/?query_hash=303a4ae99711322310f25250d988f3b7&variables=${variables}`);
  const problem = igProblem(res);
  if (problem) return { ok: false, code: problem };
  const body = res.json as { data?: { reels_media?: unknown }; errors?: unknown };
  if (body.errors && (!Array.isArray(body.errors) || body.errors.length > 0)) {
    if (Array.isArray(body.errors)) for (const error of body.errors) {
      const code = igProblem({ status: 200, json: error });
      if (code && ["RATE_LIMITED", "LOGIN_REQUIRED", "CHALLENGE", "CHECKPOINT"].includes(code)) return { ok: false, code };
    }
    // The current query reports errors on these two obsolete optional fields.
    // Neither is read or returned. Errors on identity, items, or any other field
    // still invalidate the result; so do errors without an exact indexed path.
    const data = body.data?.reels_media;
    const optional = (error: { path?: unknown }) => {
      const p = error?.path;
      if (!error || Object.keys(error).some(key => !["message", "path", "severity"].includes(key))) return false;
      if (!Array.isArray(data) || !Array.isArray(p) || p.length !== 5 || p[0] !== "reels_media" ||
          !Number.isInteger(p[1]) || p[1] < 0 || p[2] !== "items" || !Number.isInteger(p[3]) || p[3] < 0 ||
          !["story_cta_url", "story_view_count"].includes(p[4])) return false;
      const reel = data[p[1]];
      return !!reel && Array.isArray(reel.items) && !!reel.items[p[3]];
    };
    if (!Array.isArray(body.errors) || !body.errors.every(optional)) return { ok: false, code: "UNREADABLE" };
  }
  const reels = body.data?.reels_media;
  if (!Array.isArray(reels) || reels.length > 1) return { ok: false, code: "UNREADABLE" };
  if (reels.length === 0) return { ok: true, target: { igUserId: id, username: target.username ?? null }, items: [] };
  const reel = reels[0] as Record<string, unknown> | null;
  if (!reel || typeof reel !== "object") return { ok: false, code: "UNREADABLE" };
  const owner = (reel.owner ?? {}) as { id?: unknown; username?: unknown };
  if (typeof owner.id !== "string" || owner.id !== id || (owner.username !== undefined && (typeof owner.username !== "string" || !IG_HANDLE.test(owner.username)))) return { ok: false, code: "UNREADABLE" };
  if (!Array.isArray(reel.items)) return { ok: false, code: "UNREADABLE" };
  const seenAt = typeof reel.seen === "number" && Number.isFinite(reel.seen) ? reel.seen : null;
  const items: RawStory[] = [];
  for (const node of reel.items as Array<Record<string, unknown>>) {
    const storyId = node?.id;
    const takenAt = node?.taken_at_timestamp;
    if (typeof storyId !== "string" || !IG_ID.test(storyId) || typeof takenAt !== "number" || !Number.isFinite(takenAt) || !Number.isFinite(new Date(takenAt * 1000).getTime())) return { ok: false, code: "UNREADABLE" };
    const mediaOwner = node.owner as { id?: unknown } | undefined;
    if (mediaOwner?.id !== undefined && String(mediaOwner.id) !== id) return { ok: false, code: "UNREADABLE" };
    items.push({
      storyId, takenAt,
      node: { media_type: typeof node.is_video === "boolean" ? (node.is_video ? 2 : 1) : 0,
        caption: node.caption, accessibility_caption: node.accessibility_caption,
        story_polls: node.story_polls, story_questions: node.story_questions, story_quizs: node.story_quizs,
        story_sliders: node.story_sliders, story_hashtags: node.story_hashtags },
      seen: seenAt === null ? null : takenAt <= seenAt,
      liked: typeof node.viewer_has_liked === "boolean" ? node.viewer_has_liked : null,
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

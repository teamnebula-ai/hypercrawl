/**
 * X's public profile page, as a logged-out visitor gets it. This page is a
 * different build from the logged-in app: Tailwind classes and no data-testid, the
 * posts are already in the page so no timeline request fires, it shows no dates,
 * and scrolling adds nothing. Expect 5 posts, a pinned one included. Verified on
 * nine live profiles from a server address on 2026-11-05.
 */

import { cheerio } from "@hypercrawl/core";
import type { PlatformRecord } from "../types.js";

const WEB = "https://x.com";
/** X post ids are snowflakes: the top bits are milliseconds since this moment. */
const POST_EPOCH_MS = 1288834974657n;
/** Ids below this are from before November 2010 and carry no time. */
const FIRST_TIMED_ID = 29_700_000_000n;
const STATUS_PATH = /^\/([^/]+)\/status\/(\d+)$/;

/** When a post was made, from its id. The page itself shows only "Nov 3". */
export function postIdToIso(id: string): string | undefined {
  if (!/^\d{10,25}$/.test(id) || BigInt(id) < FIRST_TIMED_ID) return undefined;
  return new Date(Number((BigInt(id) >> 22n) + POST_EPOCH_MS)).toISOString();
}

/** "82 replies, 8 reposts, 97 likes" -> 82 for "repl". */
function countIn(label: string, word: string): number | undefined {
  const match = label.match(new RegExp(`([\\d,]+) ${word}`, "i"));
  return match ? Number(match[1]!.replace(/,/g, "")) : undefined;
}

/** "138.4K Followers" -> 138400. */
function compactCount(text: string): number | undefined {
  const match = text.trim().match(/^([\d.,]+)([KMB]?)/i);
  if (!match) return undefined;
  const scale = { K: 1e3, M: 1e6, B: 1e9 }[match[2]!.toUpperCase()] ?? 1;
  return Math.round(Number(match[1]!.replace(/,/g, "")) * scale);
}

type Article = Parameters<cheerio.CheerioAPI>[0];

function readPost($: cheerio.CheerioAPI, article: Article) {
  /** Elements of this post, leaving out a quoted post nested inside it. */
  const own = (selector: string) =>
    $(article).find(selector).filter((_, el) => $(el).closest("article")[0] === article);
  const link = own('a[href*="/status/"]')
    .toArray()
    .map((el) => $(el).attr("href")?.match(STATUS_PATH))
    .find(Boolean);
  const text = own('[dir="auto"]')
    .map((_, el) => $(el).text().trim())
    .get()
    .filter(Boolean)
    .join("\n\n");
  return { screenName: link?.[1], id: link?.[2], text, own };
}

function toRecord(
  $: cheerio.CheerioAPI,
  article: Article,
  post: ReturnType<typeof readPost>,
  who: { id: string; screenName: string; handle: string },
): PlatformRecord {
  const stats = post.own('[role="group"]').attr("aria-label") ?? "";
  const nested = $(article).find("article").first();
  const quoted = nested.length > 0 ? readPost($, nested[0]!) : null;
  const hrefs = post.own("a[href]").map((_i, el) => $(el).attr("href")).get().join(" ");
  const mediaTypes = (["photo", "video"] as const).filter((type) => hrefs.includes(`/${type}/`));
  const createdAt = postIdToIso(who.id);
  return {
    id: who.id,
    url: `${WEB}/${who.screenName}/status/${who.id}`,
    fields: {
      text: post.text,
      screenName: who.screenName,
      favoriteCount: countIn(stats, "like"),
      retweetCount: countIn(stats, "repost"),
      replyCount: countIn(stats, "repl"),
      mediaTypes,
      isRetweet: who.screenName.toLowerCase() !== who.handle.toLowerCase(),
      ...(quoted ? { isQuote: true, quotedText: quoted.text, quotedScreenName: quoted.screenName } : {}),
    },
    ...(createdAt ? { createdAt } : {}),
  };
}

/** The posts on a public profile page, newest first. Empty for a login wall. */
export function mapXPublicPosts(html: string, handle: string): PlatformRecord[] {
  const $ = cheerio.load(html);
  const records: PlatformRecord[] = [];
  $("article").each((_, article) => {
    if ($(article).parents("article").length > 0) return;
    const post = readPost($, article);
    if (post.id && post.screenName) records.push(toRecord($, article, post, { id: post.id, screenName: post.screenName, handle }));
  });
  return records.sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1));
}

/**
 * One post from its own page. The page lists the post first and replies after it,
 * and the post has no date link of its own, so its id comes from the URL.
 */
export function mapXPublicPost(html: string, handle: string, id: string): PlatformRecord[] {
  const $ = cheerio.load(html);
  const main = $("article").first()[0];
  if (!main) return [];
  return [toRecord($, main, readPost($, main), { id, screenName: handle, handle })];
}

/** The profile header of a public page. Empty when the page has no follower links. */
export function mapXPublicProfile(html: string, handle: string): PlatformRecord[] {
  const $ = cheerio.load(html);
  const name = $("h1").first().text().trim();
  const followers = $('a[href$="/verified_followers"], a[href$="/followers"]').first().text();
  const following = $('a[href$="/following"]').first().text();
  if (!name || (!followers && !following)) return [];
  const bio = $('[dir="auto"]').filter((_, el) => $(el).closest("article").length === 0).first();
  return [
    {
      id: handle,
      url: `${WEB}/${handle}`,
      fields: {
        handle,
        name,
        description: bio.text().trim(),
        followerCount: compactCount(followers),
        followingCount: compactCount(following),
      },
    },
  ];
}

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A small readable page for the markdown path, instead of X's 180 KB of markup. */
export function recordsHtml(records: PlatformRecord[]): string {
  const items = records.map((r) => {
    const words = String(r.fields.text ?? r.fields.description ?? "");
    return `<article><p>${escapeHtml(words)}</p><a href="${escapeHtml(r.url ?? "")}">${escapeHtml(r.createdAt ?? r.id)}</a></article>`;
  });
  return `<html><body>${items.join("")}</body></html>`;
}

/**
 * Fetch first: decide whether a plain HTTP response is good enough to serve a crawl,
 * so the browser is launched only for pages that need it.
 *
 * Pure and dependency-injected. The caller supplies the actual fetch (the server wires
 * the egress-policy-checked, throttled one), so this module never touches the network:
 *
 *   - {@link judgeFetched}: the acceptance check on one response (status, content type,
 *     page class from classifyPage, video player, enough main text).
 *   - {@link fetchFirst}: fetch, judge, and say which path should serve the page
 *     (`via: "fetch"` with the markdown, or `via: "render"` with the reason).
 *   - {@link fetchFirstEnabled}: the HYPERCRAWL_FETCH_FIRST switch (default on).
 *
 * Anything doubtful is rejected: a rejected page costs one extra plain request and then
 * takes exactly the render path it took before.
 */
import { classifyPage, type ClassifyOptions, type PageClassification } from "./page-class.js";
import { htmlToMarkdown } from "./markdown.js";
import { hasVideoPlayer } from "./video-detect.js";

/** One plain HTTP response. */
export interface FetchedDoc {
  html: string;
  status: number;
  /** The Content-Type header, when the response had one. */
  contentType?: string;
  /** The final URL (after redirects); only used to recognise video embeds. */
  url?: string;
}

/**
 * Minimum main text (characters, after the render path's markdown conversion with link
 * and image syntax removed) for a fetched page to be served without rendering.
 * Chosen on the dev corpus; see docs/prd/10x-phase5-fetch-first.md.
 */
export const FETCH_FIRST_MIN_TEXT_CHARS = 400;

export interface FetchFirstOptions {
  /** Override {@link FETCH_FIRST_MIN_TEXT_CHARS}. */
  minTextChars?: number;
  /** Replace the shared page classifier ({@link classifyPage}). */
  classify?: (html: string, status: number | undefined, opts: ClassifyOptions) => PageClassification;
}

export type RejectReason = "status" | "content-type" | "blocked" | "video" | "app-shell" | "auth-wall" | "soft-404" | "empty" | "thin";

export type FetchedVerdict =
  | { accepted: true; markdown: string; textChars: number }
  | { accepted: false; reason: RejectReason; detail?: string };

const CLASS_REASON = { "bot-block": "blocked", "app-shell": "app-shell", "auth-wall": "auth-wall", "soft-404": "soft-404", empty: "empty" } as const;
const HTML_TYPE = /^(text\/html|application\/xhtml\+xml)\b/i;

/** Characters of readable text in markdown: link targets and image syntax do not count. */
export function mainTextChars(markdown: string): number {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`|~-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim().length;
}

/**
 * A player in the markup (a <video> element or a YouTube embed iframe), not a YouTube URL that
 * merely appears in an inline script (analytics, JSON-LD lists): those pages have no player to
 * capture frames from, and rejecting them would send a third of the corpus to the browser.
 */
function hasVideoElement(html: string, url: string): boolean {
  return hasVideoPlayer(html.replace(/<script\b[\s\S]*?<\/script>/gi, ""), url);
}

/** The acceptance check for one fetched response. */
export function judgeFetched(res: FetchedDoc, opts: FetchFirstOptions = {}): FetchedVerdict {
  if (res.status >= 400 || res.status < 200) return { accepted: false, reason: "status" };
  const type = res.contentType?.trim();
  if (type ? !HTML_TYPE.test(type) : !/^\s*(<!doctype html|<html|<head|<body|<\?xml|<!--)/i.test(res.html)) {
    return { accepted: false, reason: "content-type" };
  }
  // Plain, un-rendered HTML: only a "content" page is served from the fetch. Bot blocks,
  // app shells, sign-in walls, soft 404s and empty bodies all go to the render path.
  const page = (opts.classify ?? classifyPage)(res.html, res.status, { rendered: false });
  if (page.class !== "content") {
    return { accepted: false, reason: CLASS_REASON[page.class as Exclude<typeof page.class, "content">], detail: page.reasons.join(",") };
  }
  if (hasVideoElement(res.html, res.url ?? "https://localhost/")) return { accepted: false, reason: "video" };
  // The same conversion the render path serves, so "enough text" means enough of what the caller gets.
  const markdown = htmlToMarkdown(res.html);
  const textChars = mainTextChars(markdown);
  if (textChars < (opts.minTextChars ?? FETCH_FIRST_MIN_TEXT_CHARS)) return { accepted: false, reason: "thin" };
  return { accepted: true, markdown, textChars };
}

export interface FetchFirstDeps {
  /** One plain GET of the page. The caller applies egress policy, throttling and the UA. */
  fetch: (url: string) => Promise<FetchedDoc>;
}

export interface FetchFirstRunOptions extends FetchFirstOptions {
  /** Default true. False skips the fetch entirely. */
  enabled?: boolean;
  /** Veto an otherwise accepted page (return a short reason), e.g. a soft-404 check. Gets the HTTP status too. */
  reject?: (html: string, status: number) => string | null | undefined;
}

export type FetchFirstResult =
  | { via: "fetch"; html: string; markdown: string; status: number }
  | { via: "render"; reason: string };

/** Fetch `url` plainly and say which path serves it. Never throws. */
export async function fetchFirst(
  url: string,
  deps: FetchFirstDeps,
  opts: FetchFirstRunOptions = {},
): Promise<FetchFirstResult> {
  if (opts.enabled === false) return { via: "render", reason: "disabled" };
  let res: FetchedDoc;
  try {
    res = await deps.fetch(url);
  } catch {
    return { via: "render", reason: "fetch-error" };
  }
  const verdict = judgeFetched({ url, ...res }, opts);
  if (!verdict.accepted) return { via: "render", reason: verdict.reason };
  const veto = opts.reject?.(res.html, res.status);
  if (veto) return { via: "render", reason: `caller:${veto}` };
  return { via: "fetch", html: res.html, markdown: verdict.markdown, status: res.status };
}

const OFF_WORDS = new Set(["0", "false", "no", "off"]);

/** HYPERCRAWL_FETCH_FIRST: on unless set to 0/false/no/off. */
export function fetchFirstEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env.HYPERCRAWL_FETCH_FIRST?.trim().toLowerCase();
  return v === undefined || v === "" || !OFF_WORDS.has(v);
}

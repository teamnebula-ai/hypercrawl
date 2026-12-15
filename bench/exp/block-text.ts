/**
 * Bench-local reading of an arm's returned markdown for the "browser-readable" block scoring
 * (docs/prd/10x-phase9-plan.md, V1). Is the text a real page, or a challenge / denied /
 * interstitial page, or too thin to count?
 *
 * Deliberately independent of the system under test: it does not import or copy packages/core's
 * looksBlocked or the page-class classifier. It works on markdown text only (no status, no headers),
 * so it is a separate small detector from bench/exp/sample.ts's detectChallenge (which reads the
 * raw HTML response of a plain client).
 */

/**
 * Minimum visible text (characters, after stripping links, images, URLs and markdown syntax) for
 * the returned page to count as meaningful content.
 *
 * Why 300: a challenge, denied or interstitial page carries roughly one to three short sentences
 * ("Checking your browser before accessing ...", "Access Denied. You don't have permission ...
 * Reference #..."), which is well under 300 visible characters. Logged-out shells and empty app
 * frames are in the same range. A real page with a heading, a paragraph and some navigation is
 * above it. On dev (live-p8b4, B arm) the smallest page the hand-check calls real content has
 * 385 visible characters, and the logged-out explore shell the hand-check calls unclear has 108.
 * The challenge patterns below run regardless of length, so a long challenge page is still caught.
 */
export const MIN_CONTENT_CHARS = 300;

/**
 * Pages longer than this (visible characters) are only checked for challenge phrases in their
 * opening part: a real article that mentions "captcha" or "access denied" in passing is not an
 * interstitial. Challenge pages are short, so the opening part covers all of their text.
 */
export const CHALLENGE_SCAN_LONG_PAGE = 3000;
const CHALLENGE_OPENING_CHARS = 600;

/**
 * Phrases that mark a bot challenge, a denial, or an interstitial in the page's own text. Written
 * for this bench from the generic wording such pages use; no vendor- or host-specific markup.
 */
const CHALLENGE_TEXT: readonly RegExp[] = [
  /\bjust a moment\b/i,
  /\bchecking (if the site connection is secure|your browser)\b/i,
  /\bverify(ing)? (that )?you are (a )?human\b/i,
  /\bverify you('| a)re not a robot\b/i,
  /\bare you a (human|robot)\b/i,
  /\brobot or human\b/i,
  /\bpress (&|and) hold\b/i,
  /\bhuman verification\b/i,
  /\bcomplete the (security )?check\b/i,
  /\b(enable|turn on) javascript and cookies\b/i,
  /\battention required\b/i,
  /\bpardon our interruption\b/i,
  /\byou (have been|are|were) blocked\b/i,
  /\bhas been blocked\b/i,
  /\baccess (to this page has been )?denied\b/i,
  /\brequest unsuccessful\b/i,
  /\bunusual (traffic|activity)\b/i,
  /\bcaptcha\b/i,
  /\bddos protection\b/i,
  /\bsecurity (check|service) to protect\b/i,
  /\byou don'?t have permission to access\b/i,
  /\bincident id\b/i,
  /\bray id\b/i,
];

/**
 * Bare HTTP status wording. Only counted on short pages (under STATUS_TEXT_MAX_CHARS): a documentation
 * page that explains "429 Too Many Requests" is not a 429 response.
 */
const STATUS_TEXT: readonly RegExp[] = [/\b403\b[\s\S]{0,40}\bforbidden\b|\bforbidden\b[\s\S]{0,40}\b403\b/i, /\btoo many requests\b/i, /\b(503 )?service unavailable\b/i];
export const STATUS_TEXT_MAX_CHARS = 1000;

/** Visible text of markdown: no images, link targets, bare URLs, HTML tags or markdown syntax. */
export function visibleText(markdown: string): string {
  return markdown
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/\bhttps?:\/\/\S+/g, " ")
    .replace(/[*_`#>|~[\]()]+/g, " ")
    .replace(/^\s*[-+]\s+/gm, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** True when the returned text reads as a challenge, denied or interstitial page. */
export function looksLikeChallengeText(markdown: string): boolean {
  const text = visibleText(markdown);
  const scope = text.length > CHALLENGE_SCAN_LONG_PAGE ? text.slice(0, CHALLENGE_OPENING_CHARS) : text;
  if (CHALLENGE_TEXT.some((re) => re.test(scope))) return true;
  return text.length < STATUS_TEXT_MAX_CHARS && STATUS_TEXT.some((re) => re.test(text));
}

/**
 * True when the "markdown" is a raw data blob (an embedded JSON state object) rather than page
 * text: it starts like JSON and most of it is JSON punctuation and quoted keys.
 */
export function looksLikeDataBlob(markdown: string): boolean {
  const t = markdown.trim();
  if (!/^[[{]\s*"/.test(t)) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    // Often cut off mid-object: fall back to the share of JSON key syntax.
  }
  const keys = (t.match(/"[^"\n]{1,80}"\s*:/g) ?? []).length;
  return keys >= 10 && keys / Math.max(1, t.length / 100) >= 1;
}

export type ReturnedTextVerdict = "content" | "challenge" | "data-blob" | "thin" | "empty";

/**
 * What the arm's returned markdown is, for the browser-readable block scoring:
 * - challenge: challenge, denied or interstitial text;
 * - data-blob: a raw JSON state blob, not page text;
 * - thin: fewer than MIN_CONTENT_CHARS visible characters;
 * - empty: nothing returned;
 * - content: none of those.
 */
export function returnedTextVerdict(markdown: string | null): ReturnedTextVerdict {
  if (markdown === null || markdown.trim() === "") return "empty";
  if (looksLikeChallengeText(markdown)) return "challenge";
  if (looksLikeDataBlob(markdown)) return "data-blob";
  if (visibleText(markdown).length < MIN_CONTENT_CHARS) return "thin";
  return "content";
}

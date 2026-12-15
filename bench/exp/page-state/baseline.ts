/**
 * E1 read paths: what HyperCrawl's detection says about a capture, per read path.
 * Product code is called as-is (read-only); this file only maps its verdicts onto page states.
 *
 * - plain-fetch: fetch-first's acceptance check (`judgeFetched`, core fetch-first.ts), which runs
 *   classifyPage on the un-rendered HTML, then the read verb's page-state veto
 *   (`classifyCrawlBody(html, { rendered: false, status })`). A class reject (blocked, app shell,
 *   auth wall, soft 404, status) is the state claim; a page rejected only as too thin to serve
 *   without rendering takes the page-state classifier's verdict, since "thin" is a serving
 *   threshold, not a state.
 * - rendered: the browser read (markdown read and snapshot read share it). The verdict the caller
 *   gets is `classifyCrawlBody(html, { url, rendered: true, status, blocked })` on the rendered
 *   body, with the document's HTTP status and the ladder's blocked flag (`looksBlocked(html,
 *   status)`, what fetchWithEscalation reports), as the read verb now passes them.
 *   The envelope's pageClass, when set, is the state claim; the code is the fallback.
 */
import { judgeFetched, looksBlocked, type RejectReason } from "../../../packages/core/src/index.js";
import { classifyCrawlBody, type CrawlEnvelope } from "../../../packages/mcp-server/src/site-tools.js";
import type { Capture, PageState } from "./labels.js";
import type { PageStateClassifier } from "./score.js";

const BLOCK_STATUS = new Set([401, 403, 407, 429, 503]);

export function mapFetchReject(reason: RejectReason, status: number): PageState {
  switch (reason) {
    case "blocked":
    case "auth-wall":
      return "blocked";
    case "app-shell":
      return "app_shell";
    case "empty":
    case "thin":
      return "empty";
    case "soft-404":
    case "content-type":
      return "error";
    case "video":
      return "content";
    case "status":
      return BLOCK_STATUS.has(status) ? "blocked" : "error";
  }
}

export function mapCrawlEnvelope(env: CrawlEnvelope | undefined): PageState {
  if (!env) return "content";
  if (env.code === "UNREACHABLE") return "error";
  switch (env.pageClass) {
    case "bot-block":
    case "auth-wall":
      return "blocked";
    case "app-shell":
      return "app_shell";
    case "soft-404":
      return "error";
    default:
      break;
  }
  switch (env.code) {
    case "CHALLENGE":
    case "BLOCKED_403":
    case "BLOCKED_429":
    case "AUTH_WALL":
      return "blocked";
    case "APP_SHELL":
      return "app_shell";
    case "EMPTY":
      return /soft-404|not-found/i.test(env.error) ? "error" : "empty";
    default:
      return "error";
  }
}

export const plainFetchState: PageStateClassifier = (c: Capture) => {
  const contentType = c.headers["content-type"] ?? c.headers["Content-Type"];
  const v = judgeFetched({ html: c.html, status: c.status, url: c.finalUrl, ...(contentType ? { contentType } : {}) });
  const veto = () => mapCrawlEnvelope(classifyCrawlBody(c.html, { rendered: false, url: c.url, status: c.status }));
  if (!v.accepted) return v.reason === "thin" ? veto() : mapFetchReject(v.reason, c.status);
  return veto();
};

export const renderedPathState: PageStateClassifier = (c: Capture) => {
  return mapCrawlEnvelope(classifyCrawlBody(c.html, { rendered: true, url: c.url, status: c.status, blocked: looksBlocked(c.html, c.status) }));
};

/**
 * Which captures a path is judged on: `plain` (the plain responses), `final` (per page, the rendered
 * capture when there is one, else the plain one: what the browser read would see), or `all`.
 */
export type CaptureSet = "plain" | "final" | "all";

export interface EvalPath { captures: CaptureSet; classify: PageStateClassifier }

export const BASELINE_PATHS: Record<string, EvalPath> = {
  "plain-fetch": { captures: "plain", classify: plainFetchState },
  rendered: { captures: "final", classify: renderedPathState },
};

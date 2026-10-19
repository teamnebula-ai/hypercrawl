/**
 * @hypercrawl/core — ats-sweep.ts
 *
 * Sweep a list of company domains for hiring signals: find each company's careers page,
 * identify the ATS behind it ({@link detectAts}), read the real board, and report what
 * fired.
 *
 * WHY THE STATUSES ARE SO GRANULAR. The failure this module exists to prevent is a
 * sweep that reports zeros and gets read as "these companies aren't hiring". On
 * 2026-09-14 that happened four separate times in one session — bad board tokens, a
 * shell-quoting bug, a dead proxy, and a careers page that renders its listings inside
 * a web component. Every one produced a clean-looking column of zeros, and each was a
 * different bug. So a {@link SweepResult} never says "no" with one word: `no_signal`
 * (we read the board and the fingerprint did not fire) is a finding, while `unreachable`,
 * `no_ats`, `vendor_without_token` and `needs_render` are all "we did not get to look",
 * and a caller must be able to tell them apart at a glance.
 *
 * SEQUENTIAL BY DEFAULT, deliberately. Concurrency is what took the crawler down the
 * same day: every capture launches a browser (~6 processes, ~460 MB), and a dozen in
 * flight exhausts a 2 vCPU / 4 GB host. The residential proxy throttles concurrent
 * tunnels too, so parallel sweeps fail twice over. `concurrency` exists as an option,
 * but the default is 1 and raising it is a decision, not a convenience.
 */

import {
  detectAts,
  jobsEndpoint,
  pageUrl,
  parseBoard,
  parseCareerSite,
  careerSitePageUrl,
  renderFallback,
  matchesHiringFingerprint,
  type AtsJob,
  type AtsVendor,
} from "./ats.js";
import { looksBlocked } from "./escalate.js";

/** One fetch. Injected so the sweep is testable without a network or a browser. */
export interface SweepFetch {
  (url: string): Promise<{ status: number; body: string }>;
}

export type SweepStatus =
  /** Board read, fingerprint fired. */
  | "matched"
  /** Board read, fingerprint did not fire. The only status that means "no". */
  | "no_signal"
  /** No careers page answered. */
  | "unreachable"
  /** Careers page read, no ATS behind it (hand-rolled board, or none). */
  | "no_ats"
  /** ATS identified but the board name is not on the page — needs a human or another source. */
  | "vendor_without_token"
  /** Board located, but this vendor serves HTML rather than JSON/RSS: render it. */
  | "needs_render"
  /** Board URL answered, but nothing parsed out of it. */
  | "unreadable"
  /** Board read and understood — it has no open roles at all. A finding, not a gap. */
  | "empty_board"
  /**
   * A page answered, but it was a bot challenge or block rather than the careers page.
   * Kept separate from `no_ats` because "we were turned away" and "this firm has no ATS"
   * are opposite conclusions that look identical in the HTML if you do not check.
   */
  | "blocked";

export interface SweepResult {
  domain: string;
  status: SweepStatus;
  vendor: AtsVendor;
  token?: string;
  /** The listing URL, when one could be built. */
  boardUrl?: string;
  /** Total roles on the board — only meaningful for `matched` / `no_signal`. */
  jobCount?: number;
  aiRoles?: string[];
  supportingRoles?: string[];
  /** Which careers URL produced the detection. */
  sourceUrl?: string;
  /** Board pages fetched — 1 unless the vendor paginates. */
  pages?: number;
  /** True when a page cap stopped the read, so `jobCount` is a floor, not the total. */
  truncated?: boolean;
  /** Human-readable detail, always present for non-terminal statuses. */
  note?: string;
}

export interface SweepOptions {
  /** Careers paths to try, in order. */
  paths?: string[];
  /**
   * Parallel domains. Defaults to 1. Raising it risks both the crawler host and the
   * proxy's concurrent-tunnel limit — see the module header.
   */
  concurrency?: number;
  /** Called after each domain so a long sweep can stream progress. */
  onResult?: (r: SweepResult) => void;
}

const DEFAULT_PATHS = ["/careers", "/careers/", "/jobs", "/about/careers"];

/**
 * Where a careers page actually lives. The apex paths come first, then the careers
 * SUBDOMAIN — which is not an edge case: a Teamtailor board sits on `careers.<domain>`
 * and the apex page may only link to it, so a sweep that never leaves the apex reports
 * `no_ats` for a company that has a perfectly readable board one hostname over.
 */
function candidateUrls(domain: string, paths: string[]): string[] {
  const apex = paths.map((p) => `https://${domain}${p}`);
  const subs = [
    `https://careers.${domain}/jobs`,
    `https://careers.${domain}`,
    `https://jobs.${domain}`,
  ];
  return [...apex, ...subs];
}

/**
 * Vendors whose listing endpoint returns JSON or RSS that {@link parseJobs} understands.
 * Everything else serves an HTML board that has to be rendered, which is a different
 * (and much slower) code path — so we say so rather than reporting zero jobs.
 */
const MACHINE_READABLE: ReadonlySet<AtsVendor> = new Set<AtsVendor>([
  "greenhouse",
  "lever",
  "ashby",
  "smartrecruiters",
  "recruitee",
  "teamtailor",
  // Workable's widget endpoint is public JSON; jobsEndpoint already builds it, so there
  // is no reason to send the caller off to render an HTML board.
  "workable",
  // iCIMS is HTML, but server-rendered HTML fetched with plain HTTP — and it MUST be
  // plain HTTP, because rendering it runs a frame-buster that swaps in a branded wrapper
  // with no listing. Machine-readable here means "no browser", not "JSON".
  "icims",
]);

/** Upper bound on plain-fetched pages per board: 2,000 roles at iCIMS's twenty a page. */
const MAX_PAGES = 100;
/**
 * Upper bound on RENDERED pages per board. Each is a browser render (~40 s through the
 * proxy), and Career Site 2.0 shows ten roles a page, so this is 500 roles and roughly half
 * an hour for the largest board it admits. Past it the result says `truncated`.
 */
const MAX_RENDER_PAGES = 50;

function jobKey(j: AtsJob): string {
  return j.id ?? `${j.title}|${j.url ?? ""}`;
}

/** Sweep one domain. Never throws: a sweep of hundreds must survive any single failure. */
export async function sweepDomain(
  domain: string,
  fetch: SweepFetch,
  opts: SweepOptions = {},
): Promise<SweepResult> {
  const paths = opts.paths ?? DEFAULT_PATHS;
  const base = { domain, vendor: "unknown" as AtsVendor };

  let sawPage = false;
  let sawBlock = false;
  /**
   * A vendor identified with no usable board name. This is a real finding, but the
   * WEAKEST one, and holding it instead of returning it is the point: arcfield.com's
   * apex /careers carries only a `www.icims.com` marketing link, while
   * careers.arcfield.com/jobs carries the actual `careers-arcfield1` portal. Returning
   * on the first weak hit ended the search at the worst evidence available and reported
   * `vendor_without_token` for a company whose board was one candidate URL away.
   */
  let weak: SweepResult | undefined;
  for (const url of candidateUrls(domain, paths)) {
    let res: { status: number; body: string };
    try {
      res = await fetch(url);
    } catch (err) {
      continue; // try the next path; only report unreachable if none answer
    }
    if (res.status !== 200 || res.body.length === 0) continue;

    const det = detectAts(res.body, url);
    if (det.vendor === "unknown") {
      // Only now ask whether we were turned away. Detection order matters: a page we
      // could read an ATS out of is real content by definition, and `looksBlocked`
      // treats any short body without an <h1> as a challenge stub — which would
      // condemn a perfectly good script-driven board.
      if (looksBlocked(res.body, res.status)) sawBlock = true;
      else sawPage = true;
      continue;
    }
    sawPage = true;

    if (!det.token) {
      weak ??= {
        ...base,
        vendor: det.vendor,
        status: "vendor_without_token",
        sourceUrl: url,
        note: `${det.vendor} detected but the board identifier is not on the page (signal: ${det.signals[0] ?? "n/a"})`,
      };
      continue; // a later candidate URL may name the board
    }

    const boardUrl = jobsEndpoint(det);
    if (!boardUrl) {
      weak ??= {
        ...base,
        vendor: det.vendor,
        token: det.token,
        status: "vendor_without_token",
        sourceUrl: url,
        note: `${det.vendor} needs an identifier this page does not carry`,
      };
      continue; // a later candidate URL may carry the missing part
    }

    if (!MACHINE_READABLE.has(det.vendor)) {
      return {
        ...base,
        vendor: det.vendor,
        token: det.token,
        boardUrl,
        status: "needs_render",
        sourceUrl: url,
        note: `${det.vendor} serves an HTML board; render ${boardUrl} to read it`,
      };
    }

    let board: { status: number; body: string };
    try {
      board = await fetch(boardUrl);
    } catch (err) {
      return {
        ...base,
        vendor: det.vendor,
        token: det.token,
        boardUrl,
        status: "unreadable",
        sourceUrl: url,
        note: `board fetch threw: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (board.status !== 200) {
      return {
        ...base,
        vendor: det.vendor,
        token: det.token,
        boardUrl,
        status: "unreadable",
        sourceUrl: url,
        note: `board returned HTTP ${board.status}`,
      };
    }

    const parsed = parseBoard(det.vendor, board.body);
    if (!parsed.ok) {
      // Not the board — but sometimes the answer says where the board is (the iCIMS
      // Career Site 2.0 redirect stub). That is a render target, not an unreadable payload.
      const renderAt = renderFallback(det.vendor, board.body);
      if (renderAt) {
        // Career Site 2.0: render the vanity portal page by page. `fetch` routes a
        // non-machine URL to the renderer, which is exactly what this portal needs.
        const read = await readCareerSite(renderAt, fetch);
        if (!read) {
          // The portal did not render as a Career Site page. Say where it is and stop —
          // an honest needs_render beats a confident zero.
          return {
            ...base,
            vendor: det.vendor,
            token: det.token,
            boardUrl: renderAt,
            status: "needs_render",
            sourceUrl: url,
            note: `${det.vendor} redirected to ${renderAt}, which did not render as a job list; render it by hand to read it`,
          };
        }
        return finish(base, det, renderAt, url, read.jobs, read.pages, read.truncated);
      }
      return {
        ...base,
        vendor: det.vendor,
        token: det.token,
        boardUrl,
        status: "unreadable",
        sourceUrl: url,
        note: "board answered but the payload could not be parsed",
      };
    }
    const jobs = [...parsed.jobs];

    // Page through vendors that paginate. Stop the moment a page adds nothing new —
    // which is also exactly what a page past the end looks like — and dedupe on id so a
    // board that shifts under us between requests cannot double-count.
    let pages = 1;
    let truncated = false;
    const seen = new Set(jobs.map(jobKey));
    for (let page = 1; jobs.length > 0; page++) {
      if (page >= MAX_PAGES) {
        truncated = true;
        break;
      }
      const next = pageUrl(det.vendor, boardUrl, page);
      if (!next) break;
      let res: { status: number; body: string };
      try {
        res = await fetch(next);
      } catch {
        break;
      }
      if (res.status !== 200) break;
      const more = parseBoard(det.vendor, res.body);
      if (!more.ok) break;
      pages++;
      const fresh = more.jobs.filter((j) => !seen.has(jobKey(j)));
      if (fresh.length === 0) break;
      for (const j of fresh) {
        seen.add(jobKey(j));
        jobs.push(j);
      }
    }
    return finish(base, det, boardUrl, url, jobs, pages, truncated);
  }

  // Nothing stronger turned up, so the weak hit is the answer after all.
  if (weak) return weak;

  if (sawBlock) {
    return {
      ...base,
      status: "blocked",
      note: "a page answered but looked like a bot challenge, not a careers page",
    };
  }
  return sawPage
    ? { ...base, status: "no_ats", note: "careers page read, no ATS behind it" }
    : { ...base, status: "unreachable", note: "no careers page answered on any candidate URL" };
}

/** The common ending once a board has been read, whichever path read it. */
function finish(
  base: { domain: string; vendor: AtsVendor },
  det: { vendor: AtsVendor; token?: string },
  boardUrl: string,
  sourceUrl: string,
  jobs: AtsJob[],
  pages: number,
  truncated: boolean,
): SweepResult {
  const common = {
    ...base,
    vendor: det.vendor,
    token: det.token,
    boardUrl,
    pages,
    ...(truncated ? { truncated: true } : {}),
    sourceUrl,
  };
  if (jobs.length === 0) {
    // Understood the board and it is genuinely empty. That is a finding ("no open
    // roles"), which is why it is NOT lumped in with a parse failure.
    return { ...common, jobCount: 0, status: "empty_board", note: "board read; no open roles" };
  }
  const fp = matchesHiringFingerprint(jobs);
  return {
    ...common,
    jobCount: jobs.length,
    aiRoles: fp.aiRoles,
    supportingRoles: fp.supportingRoles,
    status: fp.matches ? "matched" : "no_signal",
    ...(truncated ? { note: `read stopped at ${pages} rendered pages; jobCount is a floor` } : {}),
  };
}

/**
 * Read a Career Site 2.0 portal page by page. Returns null when page 1 does not parse as
 * the portal at all. Stops when the paginator says the last role has been shown, when a
 * page adds nothing new, or at the render cap.
 */
async function readCareerSite(
  portalUrl: string,
  fetch: SweepFetch,
): Promise<{ jobs: AtsJob[]; pages: number; truncated: boolean } | null> {
  const jobs: AtsJob[] = [];
  const seen = new Set<string>();
  let pages = 0;
  for (let page = 1; ; page++) {
    if (page > MAX_RENDER_PAGES) return { jobs, pages, truncated: true };
    let res: { status: number; body: string };
    try {
      res = await fetch(careerSitePageUrl(portalUrl, page));
    } catch {
      return page === 1 ? null : { jobs, pages, truncated: false };
    }
    if (res.status !== 200) return page === 1 ? null : { jobs, pages, truncated: false };
    const parsed = parseCareerSite(res.body);
    if (!parsed.ok) return page === 1 ? null : { jobs, pages, truncated: false };
    pages++;
    const fresh = parsed.jobs.filter((j) => !seen.has(jobKey(j)));
    for (const j of fresh) {
      seen.add(jobKey(j));
      jobs.push(j);
    }
    const done =
      fresh.length === 0 ||
      (parsed.last !== undefined && parsed.total !== undefined && parsed.last >= parsed.total) ||
      parsed.total === 0;
    if (done) return { jobs, pages, truncated: false };
  }
}

/**
 * Sweep many domains. Sequential unless `concurrency` is raised — see the module header
 * for why that default is not an accident.
 */
export async function sweepDomains(
  domains: string[],
  fetch: SweepFetch,
  opts: SweepOptions = {},
): Promise<SweepResult[]> {
  const limit = Math.max(1, opts.concurrency ?? 1);
  const results: SweepResult[] = [];
  const queue = [...domains];

  const worker = async (): Promise<void> => {
    for (;;) {
      const domain = queue.shift();
      if (domain === undefined) return;
      const r = await sweepDomain(domain, fetch, opts);
      results.push(r);
      opts.onResult?.(r);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, domains.length) }, worker));
  return results;
}

/** Roll a sweep up into the counts a human actually reads first. */
export function summarize(results: SweepResult[]): Record<SweepStatus, number> {
  const out: Record<SweepStatus, number> = {
    matched: 0,
    no_signal: 0,
    unreachable: 0,
    no_ats: 0,
    vendor_without_token: 0,
    needs_render: 0,
    unreadable: 0,
    blocked: 0,
    empty_board: 0,
  };
  for (const r of results) out[r.status] += 1;
  return out;
}


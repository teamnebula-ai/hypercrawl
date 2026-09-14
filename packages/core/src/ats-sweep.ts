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
  parseJobs,
  matchesHiringFingerprint,
  type AtsJob,
  type AtsVendor,
} from "./ats.js";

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
  | "unreadable";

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
]);

/** Sweep one domain. Never throws: a sweep of hundreds must survive any single failure. */
export async function sweepDomain(
  domain: string,
  fetch: SweepFetch,
  opts: SweepOptions = {},
): Promise<SweepResult> {
  const paths = opts.paths ?? DEFAULT_PATHS;
  const base = { domain, vendor: "unknown" as AtsVendor };

  let sawPage = false;
  for (const path of paths) {
    const url = `https://${domain}${path}`;
    let res: { status: number; body: string };
    try {
      res = await fetch(url);
    } catch (err) {
      continue; // try the next path; only report unreachable if none answer
    }
    if (res.status !== 200 || res.body.length === 0) continue;
    sawPage = true;

    const det = detectAts(res.body, url);
    if (det.vendor === "unknown") continue; // a marketing page; try a deeper path

    if (!det.token) {
      return {
        ...base,
        vendor: det.vendor,
        status: "vendor_without_token",
        sourceUrl: url,
        note: `${det.vendor} detected but the board identifier is not on the page (signal: ${det.signals[0] ?? "n/a"})`,
      };
    }

    const boardUrl = jobsEndpoint(det);
    if (!boardUrl) {
      return {
        ...base,
        vendor: det.vendor,
        token: det.token,
        status: "vendor_without_token",
        sourceUrl: url,
        note: `${det.vendor} needs an identifier this page does not carry`,
      };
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

    const jobs = parseJobs(det.vendor, board.body);
    if (jobs.length === 0) {
      // Deliberately NOT "no_signal": an empty parse and an empty board look identical
      // from here, and calling it "not hiring" is exactly the error this module exists
      // to prevent.
      return {
        ...base,
        vendor: det.vendor,
        token: det.token,
        boardUrl,
        jobCount: 0,
        status: "unreadable",
        sourceUrl: url,
        note: "board answered but no roles parsed — empty board or unexpected payload shape",
      };
    }

    const fp = matchesHiringFingerprint(jobs);
    return {
      ...base,
      vendor: det.vendor,
      token: det.token,
      boardUrl,
      jobCount: jobs.length,
      aiRoles: fp.aiRoles,
      supportingRoles: fp.supportingRoles,
      sourceUrl: url,
      status: fp.matches ? "matched" : "no_signal",
    };
  }

  return sawPage
    ? { ...base, status: "no_ats", note: "careers page read, no ATS behind it" }
    : { ...base, status: "unreachable", note: `no careers page answered on ${paths.join(", ")}` };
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
  };
  for (const r of results) out[r.status] += 1;
  return out;
}


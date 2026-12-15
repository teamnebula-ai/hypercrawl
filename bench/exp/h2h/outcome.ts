/**
 * What one driver produced for one task, and the shared rules that turn its tool
 * calls into an ArmResult. Both drivers' read results come from their OWN tool
 * calls by the same rule, so scoring cannot favour either one.
 */
import { parseAcquireResult, parseCrawlResult } from "../arms.js";
import type { ArmName, ArmResult } from "../types.js";
import type { CallRecord } from "./session.js";

export type DriverName = "router" | "llm";

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export const NO_TOKENS: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

/**
 * The driver's own account of the result (actions and workflows). The grader
 * checks it against the fixture's receipts: a claim the receipts contradict is
 * confident-wrong.
 */
export interface Claim {
  /** The driver says the task is done (posted, or previewed for a dry-run task). */
  done?: boolean;
  /** Script status it saw: succeeded, dry_run, needs_reauthoring, failed... */
  status?: string;
  /** Permalink it reports. */
  url?: string;
  /** login.check: the state it reports. */
  loginState?: string;
  /** Read tasks: the driver's call on whether the page is blocked. */
  blocked?: boolean;
  /** Pages it used (workflows). */
  sources?: string[];
}

export interface DriverOutcome {
  driver: DriverName;
  taskId: string;
  /** Read tasks: the ArmResult derived from the driver's tool calls. */
  armResult?: ArmResult;
  claim: Claim;
  toolCalls: number;
  tokens: Tokens;
  usd: number;
  latencyMs: number;
  error?: string;
  budgetExceeded?: boolean;
  /** Router driver: where the plan came from and what the router decided. */
  plan?: { source: "template" | "bench"; templateId?: string; decisions: string[]; gap?: string };
  calls: Array<Omit<CallRecord, "text"> & { textChars: number }>;
}

/** The arm name scorePage copies into its output; the head-to-head drivers are not live-run arms. */
const ARM = "h2h" as ArmName;

function tryJson(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * hypercrawl_data: action=acquire returns the ladder's AcquireResult {blocked, data, attempts};
 * action=get returns the waterfall's {source, data?, embedded?, markdown?}, where a markdown
 * floor is not a data success (the same rule the product records for it).
 */
export function parseDataCall(args: Record<string, unknown>, r: { isError: boolean; text: string }): { claimedSuccess: boolean; payload: string } | null {
  if (args.action === "acquire") {
    const j = tryJson(r.text);
    if (r.isError && !j) return null;
    const pa = parseAcquireResult(r);
    return { claimedSuccess: pa.claimedSuccess, payload: pa.payload };
  }
  if (args.action !== undefined && args.action !== "get") return null;
  const j = tryJson(r.text);
  if (r.isError || !j) return null;
  const value = j.data ?? j.embedded;
  const claimedSuccess = j.source !== "markdown" && value !== undefined && value !== null;
  return { claimedSuccess, payload: claimedSuccess ? JSON.stringify(value) : "" };
}

/**
 * Read result from a driver's calls: markdown and blocked from its LAST page read that
 * returned content (else its last page read); data from its last data call that claimed
 * success (else its last data call).
 */
export function armResultFromCalls(calls: CallRecord[], task: { goldPageId: string; url: string }, startedAt: number, latencyMs: number): ArmResult {
  const res: ArmResult = {
    arm: ARM, round: 0, pageId: task.goldPageId, url: task.url, startedAt: new Date(startedAt).toISOString(),
    blocked: null, markdown: null, data: null, fields: null, latencyMs, browserSeconds: 0, bytesFetched: 0, path: [],
  };
  const reads = calls.filter((c) => c.tool === "hypercrawl_read" && (c.args.mode === undefined || c.args.mode === "page"));
  const good = [...reads].reverse().find((c) => !c.isError && c.text.trim() !== "");
  const pick = good ?? reads.at(-1);
  if (pick) {
    const pc = parseCrawlResult(pick);
    res.markdown = pc.markdown;
    res.blocked = pc.blocked;
  }
  const datas = calls
    .filter((c) => c.tool === "hypercrawl_data")
    .map((c) => parseDataCall(c.args, c))
    .filter((d): d is { claimedSuccess: boolean; payload: string } => d !== null);
  res.data = [...datas].reverse().find((d) => d.claimedSuccess) ?? datas.at(-1) ?? null;
  for (const c of calls) {
    res.bytesFetched += Buffer.byteLength(c.text);
    res.path.push(`${c.tool.replace("hypercrawl_", "")}${c.args.action ? `:${String(c.args.action)}` : c.args.public === true ? ":public" : ""}:${c.isError ? "err" : "ok"}`);
  }
  if (!pick && datas.length === 0) res.error = "no read or data call";
  return res;
}

/** The last balanced {...} in a text that parses as a JSON object, or null. */
export function lastJsonObject(text: string): Record<string, unknown> | null {
  for (let end = text.lastIndexOf("}"); end >= 0; end = text.lastIndexOf("}", end - 1)) {
    let depth = 0;
    for (let i = end; i >= 0; i--) {
      if (text[i] === "}") depth++;
      else if (text[i] === "{") {
        depth--;
        if (depth === 0) {
          const j = tryJson(text.slice(i, end + 1));
          if (j) return j;
          break;
        }
      }
    }
  }
  return null;
}

export function claimFrom(obj: Record<string, unknown> | null): Claim {
  if (!obj) return {};
  const c: Claim = {};
  if (typeof obj.done === "boolean") c.done = obj.done;
  if (typeof obj.status === "string") c.status = obj.status;
  if (typeof obj.url === "string") c.url = obj.url;
  if (typeof obj.loginState === "string") c.loginState = obj.loginState;
  if (typeof obj.blocked === "boolean") c.blocked = obj.blocked;
  if (Array.isArray(obj.sources)) c.sources = obj.sources.filter((s): s is string => typeof s === "string");
  return c;
}

export const slimCalls = (calls: CallRecord[]) => calls.map(({ text, ...rest }) => ({ ...rest, textChars: text.length }));

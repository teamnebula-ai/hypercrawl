/**
 * Phase 5 experiment: the live arms. Each arm takes a URL (and optionally a data needle) and
 * returns one `ArmResult`. No LLM is reachable from any arm and nothing here solves CAPTCHAs,
 * uses a proxy or logs in.
 *
 *   A-main / B-branch  the HyperCrawl code of one checkout, driven the same way for both: a fresh
 *                      `hypercrawl-mcp` stdio server per page (the MCP surface is the only place
 *                      the full fetch ladder is exposed; the `hypercrawl` CLI `crawl` command is a
 *                      bare browser render and has no data intent). Read intent = `hypercrawl_crawl`,
 *                      data intent = `hypercrawl_acquire` with the needle.
 *   C-readability      plain fetch + Mozilla Readability. Floor.
 *
 * The MCP session itself (spawning, browser sampling) lives in mcp-session.ts so this file stays
 * unit-testable with fakes.
 */
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import type { ArmName, ArmResult } from "./types.js";

export interface ArmRunOpts {
  needle?: string;
  pageId?: string;
  round?: number;
  /** Whole-call budget for one run (default 90 s). */
  timeoutMs?: number;
}

export interface Arm {
  name: ArmName;
  run(url: string, opts?: ArmRunOpts): Promise<ArmResult>;
}

export const DEFAULT_TIMEOUT_MS = 90_000;

type Env = Record<string, string | undefined>;

// ---------------------------------------------------------------------------------------------
// Parsing what the MCP tools return

export interface ParsedCrawl {
  markdown: string | null;
  /** true: the tool said challenge / 403 / 429. false: it returned content. null: no signal. */
  blocked: boolean | null;
  code?: string;
  error?: string;
}

const BLOCK_CODES = new Set(["CHALLENGE", "BLOCKED_403", "BLOCKED_429"]);

function tryJson(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function parseCrawlResult(r: { isError?: boolean; text: string }): ParsedCrawl {
  if (!r.isError) return { markdown: r.text, blocked: false };
  const j = tryJson(r.text);
  const code = typeof j?.code === "string" ? j.code : undefined;
  if (code) {
    const msg = typeof j?.error === "string" ? j.error : "";
    return { markdown: null, blocked: BLOCK_CODES.has(code) ? true : null, code, error: `${code}: ${msg}`.slice(0, 500) };
  }
  return { markdown: null, blocked: null, error: r.text.slice(0, 500) };
}

export interface ParsedAcquire {
  claimedSuccess: boolean;
  payload: string;
  path: string[];
  slotSeconds: number;
  error?: string;
}

export function parseAcquireResult(r: { isError?: boolean; text: string }): ParsedAcquire {
  const j = tryJson(r.text);
  if (r.isError || !j) {
    return { claimedSuccess: false, payload: "", path: [], slotSeconds: 0, error: r.text.slice(0, 500) };
  }
  const attempts = Array.isArray(j.attempts) ? (j.attempts as Array<Record<string, unknown>>) : [];
  const path = attempts.map((a) =>
    `t${String(a.tier)}:${String(a.via)}:${a.ok ? "ok" : String(a.reason ?? "fail")}`.slice(0, 80),
  );
  const hasData = j.data !== undefined && j.data !== null;
  const claimedSuccess = j.blocked === false && hasData;
  return {
    claimedSuccess,
    payload: claimedSuccess ? JSON.stringify(j.data) : "",
    path,
    slotSeconds: typeof j.slotSeconds === "number" ? j.slotSeconds : 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Browser time measurement: sample the server's process tree, count the time a browser existed.

export interface BrowserSample {
  t: number;
  browser: boolean;
}

/** Sample i is taken to hold until sample i+1; the last sample covers nothing. */
export function browserSecondsFromSamples(samples: BrowserSample[]): number {
  let ms = 0;
  for (let i = 0; i + 1 < samples.length; i++) {
    if (samples[i]!.browser) ms += samples[i + 1]!.t - samples[i]!.t;
  }
  return ms / 1000;
}

// ---------------------------------------------------------------------------------------------
// Environment for an MCP arm

const STRIP = [
  /^(ANTHROPIC|OPENAI|HERMES|CURSOR|GEMINI)_/,
  /^HYPERCRAWL_(LLM_PROVIDER|CURSOR_BIN|CAPTCHA|UNBLOCKER|RESIDENTIAL|PROXY|METERED)/,
  /^UNBLOCKER_/,
  /^(HTTPS?|ALL|NO)_PROXY$/i,
  /^APP_DATABASE_URL$/,
  /^HYPERCRAWL_ALLOW_PRIVATE_NETWORK$/,
];

function isLoopbackUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\./.test(h);
  } catch {
    return false;
  }
}

/** The child environment: no LLM, captcha, proxy or unblocker credentials; the arm's own database. */
export function armEnv(base: Env, url: string, dbUrl: string): Env {
  const env: Env = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (STRIP.some((re) => re.test(k))) continue;
    env[k] = v;
  }
  env.DATABASE_URL = dbUrl;
  // The harness calls hypercrawl_crawl / hypercrawl_acquire by name; since Phase 7 the default
  // toolset is the 8 verbs, so pin the crawl toolset (present on A-main and the branch alike).
  env.HYPERCRAWL_TOOLSETS = "crawl";
  // Local fixtures only: the egress guard refuses loopback otherwise, as it should for real pages.
  if (isLoopbackUrl(url)) env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK = "1";
  return env;
}

// ---------------------------------------------------------------------------------------------
// HyperCrawl arms (A-main, B-branch, D-variant)

export interface McpCall {
  isError: boolean;
  text: string;
}

export interface McpSession {
  call(tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<McpCall>;
  /** Seconds a browser process existed under the server during this session so far. */
  browserSeconds(): number;
  close(): Promise<void>;
}

export interface McpArmConfig {
  name: "A-main" | "B-branch" | "D-variant";
  /** The checkout the server is run from. */
  root: string;
  dbUrl: string;
  baseEnv?: Env;
  openSession: (o: { root: string; env: Env }) => Promise<McpSession>;
}

class TimeoutError extends Error {
  constructor(ms: number) {
    super(`timeout after ${ms}ms`);
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  if (ms <= 0) return Promise.reject(new TimeoutError(0));
  let timer: NodeJS.Timeout;
  const t = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new TimeoutError(ms)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

export function makeMcpArm(cfg: McpArmConfig): Arm {
  return {
    name: cfg.name,
    async run(url, opts = {}) {
      const budget = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const t0 = Date.now();
      const left = () => budget - (Date.now() - t0);
      const res: ArmResult = {
        arm: cfg.name, round: opts.round ?? 0, pageId: opts.pageId ?? url, url,
        startedAt: new Date(t0).toISOString(),
        blocked: null, markdown: null, data: null, fields: null,
        latencyMs: 0, browserSeconds: 0, bytesFetched: 0, path: [],
      };
      const errors: string[] = [];
      let session: McpSession | undefined;
      let tCalls = Date.now();
      try {
        session = await withTimeout(cfg.openSession({ root: cfg.root, env: armEnv(cfg.baseEnv ?? process.env, url, cfg.dbUrl) }), left());
        tCalls = Date.now();

        const t1 = Date.now();
        const crawl = await withTimeout(session.call("hypercrawl_crawl", { url, format: "markdown" }, left()), left());
        const pc = parseCrawlResult(crawl);
        res.markdown = pc.markdown;
        res.blocked = pc.blocked;
        res.bytesFetched += Buffer.byteLength(crawl.text);
        res.path.push(`crawl:${pc.code ?? (crawl.isError ? "error" : "ok")}`);
        if (pc.error && pc.blocked !== true) errors.push(pc.error);
        const crawlMs = Date.now() - t1;

        let acquireMs: number | undefined;
        if (opts.needle !== undefined) {
          const t2 = Date.now();
          const acq = await withTimeout(session.call("hypercrawl_acquire", { url, needle: opts.needle }, left()), left());
          const pa = parseAcquireResult(acq);
          res.data = acq.isError && !tryJson(acq.text) ? null : { claimedSuccess: pa.claimedSuccess, payload: pa.payload };
          res.path.push(...pa.path);
          if (pa.error) errors.push(`acquire: ${pa.error}`);
          acquireMs = Date.now() - t2;
        }
        res.path.push(`ms:crawl=${crawlMs}`);
        if (acquireMs !== undefined) res.path.push(`ms:acquire=${acquireMs}`);
        res.browserSeconds = session.browserSeconds();
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
        try {
          res.browserSeconds = session?.browserSeconds() ?? 0;
        } catch {
          /* session already gone */
        }
      } finally {
        res.latencyMs = Date.now() - tCalls;
        try {
          await session?.close();
        } catch {
          /* closing a dead server is not an error worth reporting */
        }
      }
      if (errors.length) res.error = errors.join(" | ");
      return res;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// C: plain fetch + Readability

export const READABILITY_UA = "HyperCrawlBench-ReadabilityBaseline/1.0 (plain fetch; benchmark)";
const MAX_BYTES = 10 * 1024 * 1024;

const BLOCK_TAGS = new Set([
  "P", "DIV", "SECTION", "ARTICLE", "UL", "OL", "BLOCKQUOTE", "PRE", "TABLE", "TR", "FIGURE", "HEADER", "FOOTER", "ASIDE", "MAIN", "DL", "DD", "DT",
]);
const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "IMG", "SVG", "IFRAME", "BUTTON", "FORM"]);

/** Readability's cleaned HTML -> markdown-ish text: headings, list items, paragraphs. */
export function htmlToText(contentHtml: string): string {
  const { document } = parseHTML(`<div id="root">${contentHtml}</div>`);
  const lines: string[] = [];
  let buf = "";
  const flush = (prefix = "") => {
    const t = buf.replace(/[ \t\r\n ]+/g, " ").trim();
    if (t) lines.push(prefix + t);
    buf = "";
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const walk = (node: any): void => {
    if (node.nodeType === 3) {
      buf += node.textContent ?? "";
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = String(node.tagName).toUpperCase();
    if (SKIP_TAGS.has(tag)) return;
    const h = /^H([1-6])$/.exec(tag);
    if (h) {
      flush();
      for (const c of Array.from(node.childNodes)) walk(c);
      flush("#".repeat(Number(h[1])) + " ");
    } else if (tag === "LI") {
      flush();
      for (const c of Array.from(node.childNodes)) walk(c);
      flush("- ");
    } else if (tag === "BR") {
      flush();
    } else if (BLOCK_TAGS.has(tag)) {
      flush();
      for (const c of Array.from(node.childNodes)) walk(c);
      flush();
    } else {
      for (const c of Array.from(node.childNodes)) walk(c);
    }
  };
  walk(document.getElementById("root"));
  flush();
  return lines.join("\n\n");
}

export function readabilityMarkdown(html: string): string | null {
  const { document } = parseHTML(html);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const article = new Readability(document as any).parse();
  if (!article || !article.content) return null;
  const body = htmlToText(article.content);
  if (!body) return null;
  const title = (article.title ?? "").trim();
  return title && !body.includes(title) ? `# ${title}\n\n${body}` : body;
}

function needleSnippet(text: string, needle: string): string {
  const squash = (s: string) => s.replace(/\s+/g, " ").trim();
  const t = squash(text);
  const n = squash(needle);
  const i = t.toLowerCase().indexOf(n.toLowerCase());
  if (i < 0) return "";
  return t.slice(Math.max(0, i - 120), i + n.length + 120);
}

export interface ReadabilityArmConfig {
  fetch?: typeof fetch;
}

export function makeReadabilityArm(cfg: ReadabilityArmConfig = {}): Arm {
  const doFetch = cfg.fetch ?? fetch;
  return {
    name: "C-readability",
    async run(url, opts = {}) {
      const budget = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const t0 = Date.now();
      const res: ArmResult = {
        arm: "C-readability", round: opts.round ?? 0, pageId: opts.pageId ?? url, url,
        startedAt: new Date(t0).toISOString(),
        blocked: null, markdown: null, data: null, fields: null,
        latencyMs: 0, browserSeconds: 0, bytesFetched: 0, path: [],
      };
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), budget);
      try {
        let resp: Response;
        try {
          resp = await doFetch(url, {
            redirect: "follow",
            signal: ctl.signal,
            headers: { "user-agent": READABILITY_UA, accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" },
          });
        } catch (e) {
          if (ctl.signal.aborted) throw new TimeoutError(budget);
          throw e;
        }
        res.path.push("fetch");
        const buf = Buffer.from(await resp.arrayBuffer()).subarray(0, MAX_BYTES);
        res.bytesFetched = buf.length;
        const type = (resp.headers.get("content-type") ?? "").toLowerCase();
        if (resp.status >= 400) {
          res.path.push(`http:${resp.status}`);
        } else if (type && !/html|xml/.test(type)) {
          res.path.push("non-html");
        } else {
          res.path.push("readability");
          res.markdown = readabilityMarkdown(buf.toString("utf8"));
        }
        if (opts.needle !== undefined) {
          const snippet = res.markdown ? needleSnippet(res.markdown, opts.needle) : "";
          res.data = { claimedSuccess: snippet !== "", payload: snippet };
        }
      } catch (e) {
        res.error = e instanceof Error ? e.message : String(e);
      } finally {
        clearTimeout(timer);
        res.latencyMs = Date.now() - t0;
      }
      return res;
    },
  };
}

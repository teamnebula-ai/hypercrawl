/**
 * Secrets and names scan over commits (Phase 8 V1). Usage:
 *
 *   npx tsx bench/exp/scan-diff.ts --range <a>..<b> [--allowlist bench/scan-allowlist.json]
 *   npx tsx bench/exp/scan-diff.ts --last 30 [--head <sha>]
 *
 * Each commit is scanned on its own, so a secret added and removed inside the range is still
 * found (history keeps it). Fails on lines that add secret-like strings (API key shapes, `sk-`
 * keys, bearer tokens, private keys, key-like assignments) or absolute home paths, and on added
 * `.env` files, `hosted.json`, saved browser sessions or cookie files, and files over 1 MB.
 * False positives go in the allowlist file with a reason. Matched secrets are never printed in
 * full. Exit 1 on any finding not covered by the allowlist.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_BYTES = 1024 * 1024;

export interface Finding {
  sha: string;
  subject: string;
  file: string;
  line?: number;
  rule: string;
  /** Redacted excerpt, safe to print. */
  excerpt: string;
  /** The raw match, kept for allowlist matching only. Never printed. */
  raw: string;
  allowed?: string;
}

export interface AllowEntry {
  /** Rule name, or a prefix such as "secret". */
  rule?: string;
  /** Regex on the file path. */
  file?: string;
  /** Regex on the matched text. */
  match?: string;
  reason: string;
}

interface LineRule {
  rule: string;
  re: RegExp;
  /** Return false to drop a match (placeholders and the like). */
  keep?: (m: RegExpExecArray, line: string) => boolean;
}

const PLACEHOLDER = /(example|sample|placeholder|dummy|fake|your|xxxx|changeme|redacted|test-?key|<|\$\{)/i;
const HOME_PLACEHOLDERS = new Set(["user", "username", "you", "me", "name", "example", "runner", "Shared", "USER", "USERNAME"]);

const LINE_RULES: LineRule[] = [
  { rule: "secret:private-key", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----/g },
  { rule: "secret:aws-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { rule: "secret:sk-key", re: /\bsk-(?:ant-|proj-|live-|or-)?[A-Za-z0-9_-]{20,}/g, keep: (m) => !PLACEHOLDER.test(m[0]) },
  { rule: "secret:stripe-key", re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { rule: "secret:github-token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g },
  { rule: "secret:slack-token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { rule: "secret:google-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  {
    rule: "secret:bearer",
    re: /\b[Bb]earer\s+([A-Za-z0-9._~+/-]{20,}=*)/g,
    keep: (m) => /\d/.test(m[1]!) && /[A-Za-z]/.test(m[1]!) && !PLACEHOLDER.test(m[1]!),
  },
  {
    rule: "secret:assignment",
    re: /\b(?:api[_-]?key|apikey|secret|token|passw(?:or)?d|access[_-]?key)\w*["']?\s*[:=]\s*["'`]([A-Za-z0-9_\-./+=]{20,})["'`]/gi,
    keep: (m) => /\d/.test(m[1]!) && /[A-Za-z]/.test(m[1]!) && !PLACEHOLDER.test(m[1]!),
  },
  {
    rule: "home-path",
    re: /(?<![\w.])\/(?:Users|home)\/([A-Za-z0-9._-]+)/g,
    keep: (m) => !HOME_PLACEHOLDERS.has(m[1]!),
  },
];

export function scanLine(line: string): { rule: string; raw: string }[] {
  const out: { rule: string; raw: string }[] = [];
  for (const r of LINE_RULES) {
    r.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = r.re.exec(line))) {
      if (!r.keep || r.keep(m, line)) out.push({ rule: r.rule, raw: m[0] });
    }
  }
  // A key that matched a specific shape is not also reported as a generic assignment.
  if (out.some((f) => f.rule !== "secret:assignment" && f.rule.startsWith("secret:")))
    return out.filter((f) => f.rule !== "secret:assignment");
  return out;
}

export function scanPath(path: string): string | null {
  const base = path.split("/").pop()!;
  if (/^\.env(\..+)?$/.test(base) && !/^\.env\.(example|sample|template|defaults)$/.test(base)) return "env-file";
  if (base === "hosted.json") return "hosted-json";
  if (/(^|\/)playwright-profiles\//.test(path)) return "browser-session";
  if (/^(Cookies|Login Data|Local State|Web Data)(-journal)?$/.test(base)) return "browser-session";
  if (/cookies?([._-][^/]*)?\.(json|txt|sqlite|db)$/i.test(base)) return "browser-session";
  if (/storage[-_]?state[^/]*\.json$/i.test(base)) return "browser-session";
  if (/(^|[._-])session[^/]*\.(json|db|sqlite|dat)$/i.test(base) && !/schema/i.test(base)) return "browser-session";
  return null;
}

export function redact(rule: string, raw: string): string {
  if (rule === "home-path") {
    const m = /^(\/(?:Users|home)\/)(.)/.exec(raw);
    return m ? `${m[1]}${m[2]}***` : "home path";
  }
  if (rule.startsWith("secret:")) return `${raw.slice(0, 4)}... (${raw.length} chars)`;
  return raw;
}

export function validateAllowlist(raw: unknown): AllowEntry[] {
  if (!Array.isArray(raw)) throw new Error("scan allowlist: expected an array");
  return raw.map((e, i) => {
    const a = e as Partial<AllowEntry>;
    if (typeof a.reason !== "string" || !a.reason.trim()) throw new Error(`scan allowlist[${i}]: missing reason`);
    if (!a.file && !a.match) throw new Error(`scan allowlist[${i}]: needs a file or match regex`);
    for (const k of ["file", "match"] as const) if (a[k]) new RegExp(a[k]!);
    return a as AllowEntry;
  });
}

function allowedBy(f: Finding, allow: AllowEntry[]): string | undefined {
  for (const a of allow) {
    if (a.rule && f.rule !== a.rule && !f.rule.startsWith(`${a.rule}:`)) continue;
    if (a.file && !new RegExp(a.file).test(f.file)) continue;
    if (a.match && !new RegExp(a.match).test(f.raw)) continue;
    return a.reason;
  }
  return undefined;
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function resolveCommits(repo: string, o: { range?: string; last?: number; head?: string }): string[] {
  const args = o.range ? ["rev-list", "--reverse", "--topo-order", o.range] : ["rev-list", "-n", String(o.last), o.head ?? "HEAD"];
  const shas = git(repo, args).split("\n").filter(Boolean);
  return o.range ? shas : shas.reverse();
}

/** Scan commits oldest first. Merges are diffed against their first parent; repeats are dropped. */
export function scanCommits(repo: string, shas: string[], allow: AllowEntry[], maxBytes = MAX_BYTES): Finding[] {
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const push = (f: Finding) => {
    const k = `${f.file}\0${f.rule}\0${f.raw}`;
    if (seen.has(k)) return;
    seen.add(k);
    f.allowed = allowedBy(f, allow);
    findings.push(f);
  };
  for (const sha of shas) {
    const [parentsLine, subject] = git(repo, ["log", "-1", "--format=%P%x1f%s", sha]).trimEnd().split("\x1f") as [string, string];
    const parents = parentsLine ? parentsLine.split(" ") : [];
    const diffArgs =
      parents.length === 0
        ? ["show", "--format=", "--root", sha]
        : ["diff", parents[0]!, sha];
    const status = git(repo, [...diffArgs, "--no-renames", "--name-status", "--no-color"])
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split("\t") as [string, string]);
    const live = status.filter(([s]) => s !== "D").map(([, p]) => p);
    for (const p of live) {
      const rule = scanPath(p);
      if (rule) push({ sha, subject, file: p, rule, excerpt: p, raw: p });
    }
    // Sizes of added or modified blobs.
    for (let i = 0; i < live.length; i += 200) {
      const chunk = live.slice(i, i + 200);
      for (const row of git(repo, ["ls-tree", "-l", sha, "--", ...chunk]).split("\n").filter(Boolean)) {
        const m = /^\S+ (\S+) \S+\s+(\d+|-)\t(.+)$/.exec(row);
        if (!m || m[1] !== "blob" || m[2] === "-") continue;
        const size = Number(m[2]);
        if (size > maxBytes)
          push({ sha, subject, file: m[3]!, rule: "large-file", excerpt: `${(size / 1024 / 1024).toFixed(2)} MB`, raw: m[3]! });
      }
    }
    // Added lines.
    const patch = git(repo, [...diffArgs, "--no-renames", "--no-color", "-U0", "--no-ext-diff"]);
    let file = "";
    let lineNo = 0;
    for (const l of patch.split("\n")) {
      if (l.startsWith("+++ ")) {
        file = l.startsWith("+++ b/") ? l.slice(6) : "";
        continue;
      }
      const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
      if (h) {
        lineNo = Number(h[1]);
        continue;
      }
      if (!file || !l.startsWith("+")) continue;
      for (const hit of scanLine(l.slice(1)))
        push({ sha, subject, file, line: lineNo, rule: hit.rule, excerpt: redact(hit.rule, hit.raw), raw: hit.raw });
      lineNo++;
    }
  }
  return findings;
}

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function renderScan(findings: Finding[], label: string): string {
  const bad = findings.filter((f) => !f.allowed);
  const lines = [`## scan-diff ${label}`, ""];
  lines.push(`${findings.length} findings, ${bad.length} not allowlisted.`, "");
  if (findings.length) {
    lines.push("| commit | file | rule | excerpt | allowed |", "| --- | --- | --- | --- | --- |");
    for (const f of findings)
      lines.push(
        `| ${f.sha.slice(0, 7)} | ${cell(f.file)}${f.line ? `:${f.line}` : ""} | ${f.rule} | ${cell(f.excerpt)} | ${f.allowed ? cell(f.allowed) : ""} |`,
      );
    lines.push("");
  }
  lines.push(`Result: ${bad.length ? "FAIL" : "PASS"}`);
  return lines.join("\n") + "\n";
}

export interface Args {
  range?: string;
  last?: number;
  head?: string;
  allowlist: string;
}

export const DEFAULT_ALLOWLIST = "bench/scan-allowlist.json";
const USAGE = "usage: scan-diff.ts (--range <a>..<b> | --last N [--head <sha>]) [--allowlist <file>]";

export function parseArgs(argv: string[]): Args {
  const a: Args = { allowlist: DEFAULT_ALLOWLIST };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]!;
    const v = () => {
      const x = argv[++i];
      if (x === undefined) throw new Error(`${k} needs a value\n${USAGE}`);
      return x;
    };
    if (k === "--range") a.range = v();
    else if (k === "--last") a.last = Number(v());
    else if (k === "--head") a.head = v();
    else if (k === "--allowlist") a.allowlist = v();
    else throw new Error(`unknown argument ${k}\n${USAGE}`);
  }
  if (!a.range && !a.last) throw new Error(`--range or --last is required\n${USAGE}`);
  return a;
}

export function main(argv: string[], cwd = process.cwd()): { exitCode: number; markdown: string } {
  const args = parseArgs(argv);
  const repo = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  const allowPath = resolve(repo, args.allowlist);
  const allow = existsSync(allowPath) ? validateAllowlist(JSON.parse(readFileSync(allowPath, "utf8"))) : [];
  const shas = resolveCommits(repo, args);
  const findings = scanCommits(repo, shas, allow);
  const label = args.range ?? `last ${args.last} commits of ${args.head ?? "HEAD"}`;
  return { exitCode: findings.some((f) => !f.allowed) ? 1 : 0, markdown: renderScan(findings, `${label} (${shas.length} commits)`) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const r = main(process.argv.slice(2));
    process.stdout.write(r.markdown);
    process.exit(r.exitCode);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
}

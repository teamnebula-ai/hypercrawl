/**
 * Helpers for the agent-browser comparison runner: arguments, read order, the
 * agent-browser CLI as a subprocess (one named session per use, always closed),
 * and process-tree RSS from `ps`.
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { AbRunner } from "./actions.js";
import type { ReadSystem } from "./report.js";
import { isHoldoutPath } from "../seal.js";

export const SECTIONS = ["reads", "actions", "bot", "resources"] as const;
/** HYPERCRAWL_SNAPSHOT=1 (experimental) sections: run only when named. */
export const SNAPSHOT_SECTIONS = ["snapreads", "refactions"] as const;
export type Section = (typeof SECTIONS)[number] | (typeof SNAPSHOT_SECTIONS)[number];
const ALL_SECTIONS: readonly string[] = [...SECTIONS, ...SNAPSHOT_SECTIONS];

export interface AbArgs {
  bin: string;
  out: string;
  gold: string;
  h2h: string;
  db: string;
  sections: Section[];
  n: number;
  resourceReps: number;
  limit?: number;
  /** A read-pages.json from an earlier run: read exactly these pages, in this order. */
  pages?: string;
}

export function parseAbArgs(argv: string[]): AbArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      "agent-browser-bin": { type: "string" }, out: { type: "string" }, gold: { type: "string" }, h2h: { type: "string" },
      db: { type: "string" }, sections: { type: "string" }, n: { type: "string" }, "resource-reps": { type: "string" }, limit: { type: "string" }, pages: { type: "string" },
    },
  });
  if (!values["agent-browser-bin"]) throw new Error("--agent-browser-bin <path to the agent-browser binary> is required");
  if (!values.out) throw new Error("--out <results dir> is required");
  const exp = join(homedir(), "Stash/hypercrawl-exp");
  const gold = values.gold ?? join(exp, "dev/gold.json");
  if (isHoldoutPath(resolve(gold))) throw new Error("--gold: this bench uses dev data only, never holdout");
  const sections = (values.sections ?? SECTIONS.join(",")).split(",").map((x) => x.trim()) as Section[];
  for (const s of sections) if (!ALL_SECTIONS.includes(s)) throw new Error(`unknown section ${s} (one of ${ALL_SECTIONS.join(", ")})`);
  return {
    bin: values["agent-browser-bin"], out: values.out, gold,
    h2h: values.h2h ?? join(exp, "phase7/w3-headtohead/router.jsonl"),
    db: values.db ?? "postgresql://hc@127.0.0.1:54329/arm_ab",
    sections, n: Number(values.n ?? 64), resourceReps: Number(values["resource-reps"] ?? 5),
    ...(values.limit ? { limit: Number(values.limit) } : {}),
    ...(values.pages ? { pages: values.pages } : {}),
  };
}

/** Page i: even pages HyperCrawl first, odd pages agent-browser first. */
export const firstSystem = (i: number): ReadSystem => (i % 2 === 0 ? "hypercrawl" : "agent-browser");

interface PsRow {
  pid: number;
  ppid: number;
  rss: number;
  command: string;
}

function psRows(ps: string): PsRow[] {
  const out: PsRow[] = [];
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), rss: Number(m[3]), command: m[4]! });
  }
  return out;
}

/** RSS (kB) of the root pids and every descendant, from `ps -A -o pid=,ppid=,rss=,command=`. Optional command filter. */
export function treeRssKb(ps: string, roots: readonly number[], only?: RegExp): number {
  const rows = psRows(ps);
  const seen = new Set<number>();
  for (const r of rows) if (roots.includes(r.pid)) seen.add(r.pid);
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of rows) if (!seen.has(r.pid) && seen.has(r.ppid)) { seen.add(r.pid); grew = true; }
  }
  return rows.filter((r) => seen.has(r.pid) && (!only || only.test(r.command))).reduce((s, r) => s + r.rss, 0);
}

export function abDaemonPids(ps: string): number[] {
  return psRows(ps).filter((r) => /agent-browser-[a-z]+-[a-z0-9]+$/.test(r.command.trim())).map((r) => r.pid);
}

export function psSnapshot(): Promise<string> {
  return new Promise((res) => {
    execFile("ps", ["-A", "-o", "pid=,ppid=,rss=,command="], { maxBuffer: 32 * 1024 * 1024 }, (_e, stdout) => res(stdout ?? ""));
  });
}

/** Sample a process tree's RSS every `everyMs`; stop() returns the peak in MB. */
export function rssSampler(roots: () => Promise<number[]> | number[], everyMs = 100, only?: RegExp) {
  let peak = 0;
  let stopped = false;
  const tick = async () => {
    while (!stopped) {
      const ps = await psSnapshot();
      peak = Math.max(peak, treeRssKb(ps, await roots(), only));
      await new Promise((r) => setTimeout(r, everyMs));
    }
  };
  const loop = tick();
  return {
    async stop(): Promise<number> {
      stopped = true;
      await loop;
      return peak / 1024;
    },
  };
}

export interface AbCli extends AbRunner {
  session: string;
  close(): Promise<void>;
}

/**
 * agent-browser as a subprocess on one named session. Every command is killed after
 * timeoutMs. The daemon shuts itself down after 10 minutes idle as a backstop;
 * close() closes the session's browser and daemon.
 */
export function abCli(bin: string, session: string, opts: { timeoutMs?: number; json?: boolean } = {}): AbCli {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const env = { ...process.env, AGENT_BROWSER_DEFAULT_TIMEOUT: "15000" };
  const run = (args: string[]) =>
    new Promise<{ ok: boolean; out: string }>((res) => {
      const full = ["--session", session, "--idle-timeout", "10m", ...(opts.json ? ["--json"] : []), ...args];
      execFile(bin, full, { env, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, killSignal: "SIGKILL" }, (err, stdout, stderr) => {
        const out = String(stdout ?? "");
        if (err) res({ ok: false, out: out || String(stderr ?? "") || err.message });
        else res({ ok: true, out });
      });
    });
  return {
    session,
    run,
    async close() {
      await run(["close"]);
    },
  };
}

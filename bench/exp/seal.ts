/**
 * Phase 5 experiment: holdout guard. Holdout data lives outside the repo under
 * <root>/holdout/ (Phase 5) and <root>/holdout2/ (Phase 8, fresh). Opening any holdout set
 * requires HYPERCRAWL_EXP_HOLDOUT=1 and leaves a line in bench/holdout-ledger.json (JSON
 * array; committed after the look) that names the set it opened. One look per phase.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Env = Record<string, string | undefined>;

export interface LedgerEntry {
  at: string;
  gitSha: string;
  purpose: string;
  user: "exp";
  /** Holdout set opened ("holdout", "holdout2", ...). Entries written before Phase 8 lack it. */
  holdout?: string;
}

/** A holdout set is a directory directly named holdout, holdout2, holdout3, ... */
const HOLDOUT_NAME = /^holdout\d*$/;

/** The holdout set a path (or a text containing paths) belongs to, or null. */
export function holdoutNameOf(pathOrText: string): string | null {
  for (const seg of pathOrText.split(/[\/\s]+/)) if (HOLDOUT_NAME.test(seg)) return seg;
  return null;
}

/** True if the path lies inside any holdout set. */
export function isHoldoutPath(p: string): boolean {
  return holdoutNameOf(p) !== null;
}

/** The holdout set a ledger entry is for; entries from before several sets existed are the original. */
export function entryHoldout(e: LedgerEntry): string {
  return e.holdout ?? holdoutNameOf(e.purpose) ?? "holdout";
}

export const DEFAULT_LEDGER_PATH = fileURLToPath(new URL("../holdout-ledger.json", import.meta.url));

export function expRoot(env: Env = process.env): string {
  if (env.HYPERCRAWL_EXP_DIR) return env.HYPERCRAWL_EXP_DIR;
  return join(env.HOME ?? homedir(), "Stash", "hypercrawl-exp");
}

export function holdoutDir(env: Env = process.env, name = "holdout"): string {
  if (!HOLDOUT_NAME.test(name)) throw new Error(`not a holdout set name: ${name}`);
  return join(expRoot(env), name);
}

function currentGitSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dirname(fileURLToPath(import.meta.url)),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

export interface OpenHoldoutOptions {
  env?: Env;
  ledgerPath?: string;
  gitSha?: string;
  now?: () => Date;
  /** Holdout set being opened; inferred from paths in the purpose when omitted. */
  holdout?: string;
}

/** The ledger is committed: replace the data root with $EXP and the home directory with ~. */
export function redactPaths(text: string, env: Env = process.env): string {
  let out = text.split(expRoot(env)).join("$EXP");
  const home = env.HOME ?? homedir();
  if (home && home !== "/") out = out.split(home).join("~");
  return out;
}

/** Throws unless HYPERCRAWL_EXP_HOLDOUT=1; otherwise appends a ledger entry and returns it. */
export function openHoldout(purpose: string, opts: OpenHoldoutOptions = {}): LedgerEntry {
  const env = opts.env ?? process.env;
  if (env.HYPERCRAWL_EXP_HOLDOUT !== "1") {
    throw new Error("Holdout is sealed: set HYPERCRAWL_EXP_HOLDOUT=1 to open it (every open is logged to the ledger).");
  }
  const ledgerPath = opts.ledgerPath ?? DEFAULT_LEDGER_PATH;
  let ledger: LedgerEntry[] = [];
  if (existsSync(ledgerPath)) {
    const parsed: unknown = JSON.parse(readFileSync(ledgerPath, "utf8"));
    if (!Array.isArray(parsed)) throw new Error(`Holdout ledger ${ledgerPath} is not a JSON array; refusing to overwrite.`);
    ledger = parsed as LedgerEntry[];
  }
  const entry: LedgerEntry = {
    at: (opts.now ?? (() => new Date()))().toISOString(),
    gitSha: opts.gitSha ?? currentGitSha(),
    purpose: redactPaths(purpose, env),
    user: "exp",
    holdout: opts.holdout ?? holdoutNameOf(purpose) ?? "unknown",
  };
  ledger.push(entry);
  mkdirSync(dirname(ledgerPath), { recursive: true });
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + "\n");
  return entry;
}

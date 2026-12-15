/**
 * Phase 5 experiment scorer: one ArmResult against one ExpGold. PRD §3.
 * Only tasks whose gold status is "agreed" or "adjudicated" (and that have a gold body) are scored.
 */
import { returnedTextVerdict, type ReturnedTextVerdict } from "./block-text.js";
import type { ArmName, ArmResult, ExpGold, Stratum, TaskKind } from "./types.js";

/**
 * Block task rule.
 * - strict (the default, primary): the arm's blocked/open call must equal gold.
 * - browser-readable (secondary, Phase 9 V1): gold block labels come from a plain HTTP client's
 *   capture, which a real browser often gets past. When gold says blocked and the arm says open,
 *   the arm is right if its returned text is real content (not a challenge, denied or interstitial
 *   page, not a data blob, at least MIN_CONTENT_CHARS visible), and still wrong and confidently
 *   wrong otherwise. Every other case is scored as under strict. Needs no new labels.
 */
export type BlockScoring = "strict" | "browser-readable";
export const BLOCK_SCORINGS: readonly BlockScoring[] = ["strict", "browser-readable"];

export interface ScoreOptions {
  blockScoring?: BlockScoring;
}

export const TASK_KINDS: readonly TaskKind[] = ["block", "read", "data", "extract"];

/** Lowercase, strip markdown syntax, unify quotes/dashes/spaces, collapse whitespace. */
/**
 * Whether a data payload holds the needle. Payloads are usually JSON text, where a needle's quote or
 * backslash appears escaped (`\"`), so a JSON payload is also searched through its string values.
 */
export function payloadHas(payload: string, needle: string): boolean {
  const n = normalise(needle);
  if (normalise(payload).includes(n)) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return false;
  }
  const strings: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(parsed);
  return strings.some((s) => normalise(s).includes(n));
}

export function normalise(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/ /g, " ")
    .replace(/^\s*[-+]\s+/gm, "")
    .replace(/[*_`#>]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function tokens(normalised: string): string[] {
  return normalised.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** Longest common subsequence length of a (sentence) in b (window). */
function lcs(a: readonly string[], b: readonly string[]): number {
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/**
 * A sentence matches when it is a substring of the document after normalisation, or when at
 * least 90% of its tokens appear in order (as a subsequence) inside a window of 1.5x its length.
 */
export function fuzzyContains(doc: string, sentence: string): boolean {
  const d = normalise(doc);
  const s = normalise(sentence);
  if (s === "") return false;
  if (d.includes(s)) return true;
  const st = tokens(s);
  const n = st.length;
  if (n === 0) return false;
  const dt = tokens(d);
  const need = Math.ceil(0.9 * n);
  const window = Math.ceil(1.5 * n);
  // With >= 90% matched, at least one of the first floor(0.1n)+1 sentence tokens matches;
  // anchor candidate windows on those so we never scan every position with a full DP.
  const anchors = new Map<string, number>();
  for (let j = Math.min(n, Math.floor(0.1 * n) + 1) - 1; j >= 0; j--) anchors.set(st[j]!, j);
  const tried = new Set<number>();
  for (let i = 0; i < dt.length; i++) {
    const j = anchors.get(dt[i]!);
    if (j === undefined) continue;
    const start = Math.max(0, i - j);
    if (tried.has(start)) continue;
    tried.add(start);
    if (lcs(st, dt.slice(start, start + window)) >= need) return true;
  }
  return false;
}

function parseNumber(s: string): number | null {
  const t = s
    .toLowerCase()
    .replace(/\b(usd|eur|gbp|cad|aud|jpy)\b/g, "")
    .replace(/[$€£¥\s]/g, "")
    .replace(/(?<=\d),(?=\d{3}(\D|$))/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  return Number(t);
}

/** True when both strings are numbers (currency/thousands tolerant) and equal. */
export function matchesNumeric(a: string, b: string): boolean {
  const x = parseNumber(a);
  const y = parseNumber(b);
  return x !== null && y !== null && Math.abs(x - y) < 1e-9;
}

function fieldEqual(got: string, want: string): boolean {
  return normalise(got) === normalise(want) || matchesNumeric(got, want);
}

export interface TaskScore {
  kind: TaskKind;
  correct: boolean;
  /** The arm gave no signal for this task (block only). Excluded from that arm's metric. */
  noSignal: boolean;
  /** The arm claimed/returned something and gold disagrees. */
  confidentWrong: boolean;
  /** The run errored or timed out; counted wrong. */
  errored: boolean;
  /** read only: informational. */
  boilerplatePresent?: boolean;
  /** data only, when gold expects success: the needle appears in the data payload or the markdown. */
  needleReturned?: boolean;
  /** block only, browser-readable scoring only, when gold says blocked and the arm says open: what the returned text is. */
  returnedText?: ReturnedTextVerdict;
  /** extract only. */
  fields?: { correct: number; wrong: number; abstained: number };
}

export interface PageScore {
  pageId: string;
  arm: ArmName;
  round: number;
  host: string;
  stratum: Stratum;
  tasks: Partial<Record<TaskKind, TaskScore>>;
  errored: boolean;
  /** All scored (non-no-signal) tasks correct. null when no task was scored. */
  pageSuccess: boolean | null;
}

function hostOf(url: string, fallback: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return fallback;
  }
}

function eligible(gold: ExpGold, kind: TaskKind): boolean {
  const st = gold.status[kind];
  return (st === "agreed" || st === "adjudicated") && gold[kind] !== undefined;
}

export function scorePage(gold: ExpGold, r: ArmResult, opts: ScoreOptions = {}): PageScore {
  const errored = r.error !== undefined && r.error !== "";
  const tasks: Partial<Record<TaskKind, TaskScore>> = {};
  const base = (kind: TaskKind): TaskScore => ({ kind, correct: false, noSignal: false, confidentWrong: false, errored });

  if (eligible(gold, "block")) {
    const t = base("block");
    if (!errored) {
      if (r.blocked === null) t.noSignal = true;
      else {
        t.correct = r.blocked === gold.block!.blocked;
        t.confidentWrong = !t.correct;
        if (opts.blockScoring === "browser-readable" && gold.block!.blocked && r.blocked === false) {
          t.returnedText = returnedTextVerdict(r.markdown);
          if (t.returnedText === "content") {
            t.correct = true;
            t.confidentWrong = false;
          }
        }
      }
    }
    tasks.block = t;
  }

  if (eligible(gold, "read")) {
    const t = base("read");
    const { key, boilerplate } = gold.read!;
    if (!errored && r.markdown !== null) {
      t.correct = key.every((k) => fuzzyContains(r.markdown!, k));
      t.confidentWrong = !t.correct && r.markdown.trim() !== "";
      if (boilerplate) t.boilerplatePresent = fuzzyContains(r.markdown, boilerplate);
    } else if (boilerplate) t.boilerplatePresent = false;
    tasks.read = t;
  }

  if (eligible(gold, "data")) {
    const t = base("data");
    const { needle, expectSuccess } = gold.data!;
    if (expectSuccess) {
      const n = normalise(needle);
      t.needleReturned = !errored && ((r.data !== null && payloadHas(r.data.payload, needle)) || (r.markdown !== null && normalise(r.markdown).includes(n)));
    }
    if (!errored && r.data) {
      const hasNeedle = payloadHas(r.data.payload, needle);
      if (expectSuccess) {
        t.correct = r.data.claimedSuccess && hasNeedle;
        t.confidentWrong = r.data.claimedSuccess && !hasNeedle;
      } else {
        t.correct = !r.data.claimedSuccess;
        t.confidentWrong = r.data.claimedSuccess;
      }
    }
    tasks.data = t;
  }

  if (eligible(gold, "extract")) {
    const t = base("extract");
    if (!errored && r.fields === null) {
      t.noSignal = true;
      tasks.extract = t;
    } else {
    const wanted = Object.entries(gold.extract!.fields);
    const counts = { correct: 0, wrong: 0, abstained: 0 };
    for (const [name, want] of wanted) {
      const got = errored ? undefined : r.fields?.[name];
      if (got === undefined || got === null || String(got).trim() === "") counts.abstained++;
      else if (fieldEqual(String(got), want)) counts.correct++;
      else counts.wrong++;
    }
    t.fields = counts;
    t.correct = !errored && wanted.length > 0 && counts.correct === wanted.length;
    t.confidentWrong = counts.wrong > 0;
    tasks.extract = t;
    }
  }

  const counted = Object.values(tasks).filter((t): t is TaskScore => t !== undefined && !t.noSignal);
  return {
    pageId: gold.pageId,
    arm: r.arm,
    round: r.round,
    host: hostOf(gold.url, gold.pageId),
    stratum: gold.stratum,
    tasks,
    errored,
    pageSuccess: counted.length === 0 ? null : counted.every((t) => t.correct),
  };
}

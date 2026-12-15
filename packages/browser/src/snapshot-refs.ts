/**
 * @hypercrawl/browser — compact snapshot text for HYPERCRAWL_SNAPSHOT (experimental).
 *
 * One line per meaningful node: `role "name" [states] @eN` for interactive elements,
 * headings as `#` lines and body text as plain lines, unnamed wrappers and landmarks
 * collapsed. Built on {@link compactAriaSnapshot} (the tree walker the agent's aria mode
 * already uses) so there is one walker, not two; this only rewrites its lines.
 */
import { ariaElements, compactAriaSnapshot } from "./driver.js";
import type { ElementRef } from "./types.js";

export interface SnapshotTextOptions {
  /** Keep at most this many lines (0 or omitted: no cap). */
  maxLines?: number;
  /**
   * Controls and headings only: every line with a ref on an interactive role, and the
   * heading lines, flattened. Body text, wrappers and landmarks drop out; an unnamed control
   * takes its first child text as its name; a control repeated with the same role, name
   * and states is listed once; names are cut at {@link INTERACTIVE_NAME_CHARS}. `elements`
   * still lists every ref.
   */
  interactive?: boolean;
}

/** The line cap tools use for an interactive snapshot when the caller sets none. */
export const INTERACTIVE_MAX_LINES = 100;
/** Longest control name an interactive snapshot keeps. */
export const INTERACTIVE_NAME_CHARS = 80;
const INTERACTIVE_ROLE = /^(?:link|button|textbox|searchbox|combobox|checkbox|radio|switch|tab|menuitem|menuitemcheckbox|menuitemradio|option|slider|spinbutton|listbox|treeitem)\b/;
const REF_AT = / @((?:f\d+)?e\d+)/;
/** A control inside a folded line (a table row): `role "name" [states] @ref`. */
const INLINE_CONTROL = new RegExp(
  `(?:^|[\\s,|:(])(${INTERACTIVE_ROLE.source.slice(4, -3)})((?: "(?:[^"\\\\]|\\\\.)*")?(?: \\[[^\\]]*\\])*) @((?:f\\d+)?e\\d+)`,
  "g",
);

/** Rewritten lines -> the interactive subset (see SnapshotTextOptions.interactive). */
function interactiveLines(lines: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const indentOf = (l: string) => l.length - l.trimStart().length;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const t = raw.trim();
    if (/^#{1,6} /.test(t)) {
      out.push(t.length > INTERACTIVE_NAME_CHARS + 8 ? `${t.slice(0, INTERACTIVE_NAME_CHARS + 8)}…` : t);
      continue;
    }
    if (!REF_AT.test(t)) continue;
    const candidates: string[] = [];
    if (INTERACTIVE_ROLE.test(t)) {
      candidates.push(namedControl(t, raw, lines[i + 1]));
    } else {
      // A folded line (compactAriaSnapshot puts a table row on one line): each control on it.
      for (const m of t.matchAll(INLINE_CONTROL)) candidates.push(`${m[1]}${m[2]} @${m[3]}`);
    }
    for (const c of candidates) {
      const line = c.replace(/"((?:[^"\\]|\\.)*)"/, (_m, n: string) =>
        `"${n.length > INTERACTIVE_NAME_CHARS ? `${n.slice(0, INTERACTIVE_NAME_CHARS)}…` : n}"`);
      const key = line.replace(REF_AT, "");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(line);
    }
  }
  return out;

  /** A control line; an unnamed one takes the first deeper plain-text child as its name. */
  function namedControl(t: string, raw: string, next: string | undefined): string {
    if (/^\S+ "/.test(t)) return t;
    const nt = next?.trim() ?? "";
    if (next && indentOf(next) > indentOf(raw) && nt && !REF_AT.test(nt) && !nt.startsWith("#") && !/^\S+ "/.test(nt)) {
      return t.replace(/^(\S+)/, `$1 "${nt.replace(/"/g, "'")}"`);
    }
    return t;
  }
}

export interface SnapshotText {
  /** The snapshot, one node per line (plus a final "… N more lines" line when capped). */
  text: string;
  /** Node lines kept. */
  lines: number;
  /** Node lines before the cap. */
  totalLines: number;
  truncated: boolean;
  /** Every interactive element with a ref, in tree order (including any past the cap). */
  elements: ElementRef[];
}

const REF_SUFFIX = / \[((?:f\d+)?e\d+)\]/g;
const HEADING = /^(\s*)heading "((?:[^"\\]|\\.)*)"((?: \[[^\]]*\])*)$/;

function rewrite(line: string): string {
  const h = HEADING.exec(line);
  if (h) {
    const level = Number(/\[level=(\d)\]/.exec(h[3] ?? "")?.[1] ?? "2");
    const name = h[2]!.replace(/\\(.)/g, "$1");
    return `${h[1]}${"#".repeat(Math.min(Math.max(level, 1), 6))} ${name}`;
  }
  return line.replace(REF_SUFFIX, " @$1");
}

/** Render a raw AI-mode aria snapshot as compact snapshot text. */
export function renderSnapshot(raw: string, opts: SnapshotTextOptions = {}): SnapshotText {
  return renderCompactSnapshot(compactAriaSnapshot(raw), opts);
}

/** The same, from text compactAriaSnapshot already produced (driver.readPage's `aria`). */
export function renderCompactSnapshot(compact: string, opts: SnapshotTextOptions = {}): SnapshotText {
  const elements = ariaElements(compact);
  const rewritten = compact.split("\n").filter((l) => l.trim() !== "").map(rewrite);
  const all = opts.interactive ? interactiveLines(rewritten) : rewritten;
  const cap = opts.maxLines && opts.maxLines > 0 ? Math.floor(opts.maxLines) : 0;
  const truncated = cap > 0 && all.length > cap;
  const kept = truncated ? all.slice(0, cap) : all;
  const text = truncated ? [...kept, `… ${all.length - cap} more lines (maxLines=${cap})`].join("\n") : kept.join("\n");
  return { text, lines: kept.length, totalLines: all.length, truncated, elements };
}

/** "@e12" / "e12" / "f1e2" -> the bare ref; undefined for anything else. */
export function normalizeRef(ref: string | undefined): string | undefined {
  const m = /^@?((?:f\d+)?e\d+)$/.exec((ref ?? "").trim());
  return m ? m[1] : undefined;
}

export interface SnapshotDiff {
  added: string[];
  removed: string[];
  addedCount: number;
  removedCount: number;
}

/** Lines added and removed between two snapshot texts (as multisets), at most `cap` of each listed. */
export function snapshotDiff(before: string, after: string, cap = 40): SnapshotDiff {
  const count = (t: string) => {
    const m = new Map<string, number>();
    for (const l of t.split("\n")) if (l.trim()) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const a = count(before);
  const b = count(after);
  const added: string[] = [];
  const removed: string[] = [];
  for (const [l, n] of b) for (let i = 0; i < n - (a.get(l) ?? 0); i++) added.push(l);
  for (const [l, n] of a) for (let i = 0; i < n - (b.get(l) ?? 0); i++) removed.push(l);
  return { added: added.slice(0, cap), removed: removed.slice(0, cap), addedCount: added.length, removedCount: removed.length };
}

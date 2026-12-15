/**
 * Parsers for agent-browser output (bench code only; agent-browser is not a dependency).
 * `snapshot` prints one accessibility node per line:
 *
 *   <indent>- <role> ["<name>"] [<attr>, <key>=<value>, ref=eN][: <value>]
 *
 * Two spaces of indent per level. Refs (`@eN`) are what its commands target.
 */

export interface SnapNode {
  depth: number;
  role: string;
  name?: string;
  ref?: string;
  /** Bracketed attributes other than ref: `disabled` -> true, `level=1` -> "1". */
  attrs: Record<string, string | true>;
  /** Text after the trailing colon (a textbox's value, a combobox's selection). */
  value?: string;
}

const LINE = /^(\s*)- ([A-Za-z][\w-]*)(?: "((?:[^"\\]|\\.)*)")?(?: \[([^\]]*)\])?(?::\s?(.*))?$/;

export function parseSnapshot(text: string): SnapNode[] {
  const out: SnapNode[] = [];
  for (const raw of text.split("\n")) {
    const m = LINE.exec(raw.replace(/\s+$/, ""));
    if (!m) continue;
    const node: SnapNode = { depth: Math.floor(m[1]!.length / 2), role: m[2]!, attrs: {} };
    if (m[3] !== undefined) node.name = m[3].replace(/\\(.)/g, "$1");
    if (m[4] !== undefined) {
      for (const part of m[4].split(",").map((s) => s.trim()).filter(Boolean)) {
        const eq = part.indexOf("=");
        if (eq < 0) node.attrs[part] = true;
        else if (part.slice(0, eq) === "ref") node.ref = part.slice(eq + 1);
        else node.attrs[part.slice(0, eq)] = part.slice(eq + 1);
      }
    }
    if (m[5] !== undefined && m[5] !== "") node.value = m[5];
    out.push(node);
  }
  return out;
}

export interface RefQuery {
  role: string;
  name: string;
  /** Match a case-insensitive name substring instead of the whole name. */
  substring?: boolean;
  /** Skip nodes marked disabled. */
  enabledOnly?: boolean;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

export function findNode(nodes: readonly SnapNode[], q: RefQuery): SnapNode | undefined {
  const role = q.role.toLowerCase();
  const want = norm(q.name);
  return nodes.find((n) => {
    if (n.role.toLowerCase() !== role || !n.ref || n.name === undefined) return false;
    if (q.enabledOnly && n.attrs.disabled) return false;
    const got = norm(n.name);
    return q.substring ? got.includes(want) : got === want;
  });
}

/** The ref of the first node with this role and accessible name (exact, case-insensitive by default). */
export function findRef(nodes: readonly SnapNode[], q: RefQuery): string | undefined {
  return findNode(nodes, q)?.ref;
}

export type AbJson = { success: true; data: unknown } | { success: false; error: string };

/** One `agent-browser --json <cmd>` result. */
export function parseAbJson(stdout: string): AbJson {
  let j: unknown;
  try {
    j = JSON.parse(stdout.trim());
  } catch {
    return { success: false, error: `unparsed output: ${stdout.trim().slice(0, 200)}` };
  }
  const o = (j ?? {}) as Record<string, unknown>;
  if (o.success === true) return { success: true, data: o.data };
  return { success: false, error: typeof o.error === "string" ? o.error : JSON.stringify(o.error ?? o).slice(0, 200) };
}

/** Token estimate used throughout this bench: characters / 4, rounded up (no tokenizer). */
export const approxTokens = (chars: number): number => Math.ceil(chars / 4);

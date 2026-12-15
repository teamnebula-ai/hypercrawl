/**
 * Tiny structural view over an XML DOM (cheerio's xml mode, already a core
 * dependency). OOXML parsers walk elements by qualified name (`w:p`, `a:t`) in
 * document order; nothing here evaluates entities beyond the XML builtins or
 * fetches external resources.
 */
import * as cheerio from "../cheerio.js";

export interface XNode {
  type: string;
  name?: string;
  attribs?: Record<string, string>;
  children?: XNode[];
  data?: string;
}

export function parseXml(xml: string): XNode {
  // DOCTYPE/entity declarations have no place in OOXML parts; drop them so no
  // custom entity is ever expanded.
  const safe = xml.replace(/<!DOCTYPE[\s\S]*?(\[[\s\S]*?\])?\s*>/gi, "");
  const $ = cheerio.load(safe, { xml: true });
  return $.root()[0] as unknown as XNode;
}

export function kids(n: XNode | undefined): XNode[] {
  return (n?.children ?? []).filter((c) => c.type === "tag");
}

export function child(n: XNode | undefined, name: string): XNode | undefined {
  return kids(n).find((c) => c.name === name);
}

export function attr(n: XNode | undefined, name: string): string | undefined {
  return n?.attribs?.[name];
}

/** Every descendant element named `name`, in document order (depth-first). */
export function findAll(n: XNode | undefined, name: string, out: XNode[] = []): XNode[] {
  for (const c of kids(n)) {
    if (c.name === name) out.push(c);
    findAll(c, name, out);
  }
  return out;
}

export function find(n: XNode | undefined, name: string): XNode | undefined {
  for (const c of kids(n)) {
    if (c.name === name) return c;
    const hit = find(c, name);
    if (hit) return hit;
  }
  return undefined;
}

/** Concatenated text of every text node under `n`. */
export function textOf(n: XNode | undefined): string {
  if (!n) return "";
  if (n.type === "text" || n.type === "cdata") return n.data ?? "";
  return (n.children ?? []).map(textOf).join("");
}

/** Parse an OPC relationships part into id -> target (resolved against `baseDir`). */
export function relationships(xml: string | null, baseDir: string): Map<string, { target: string; type: string }> {
  const out = new Map<string, { target: string; type: string }>();
  if (!xml) return out;
  for (const r of findAll(parseXml(xml), "Relationship")) {
    const id = attr(r, "Id");
    const target = attr(r, "Target");
    if (!id || !target || attr(r, "TargetMode") === "External") continue;
    out.set(id, { target: resolvePart(baseDir, target), type: attr(r, "Type") ?? "" });
  }
  return out;
}

/** Resolve a relationship target against the part directory (`word`, `ppt/slides`). */
export function resolvePart(baseDir: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = baseDir ? baseDir.split("/") : [];
  for (const seg of target.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== "." && seg !== "") parts.push(seg);
  }
  return parts.join("/");
}

/** Title and author from docProps/core.xml. */
export function coreProps(xml: string | null): { title?: string; author?: string } {
  if (!xml) return {};
  const root = parseXml(xml);
  const title = textOf(find(root, "dc:title")).trim();
  const author = textOf(find(root, "dc:creator")).trim();
  return { ...(title ? { title } : {}), ...(author ? { author } : {}) };
}

/** A cooperative deadline for synchronous parsers. */
export class Deadline {
  constructor(private readonly at: number) {}
  get passed(): boolean {
    return Date.now() > this.at;
  }
}

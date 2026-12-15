/**
 * Offline evaluation of the DOM structure fingerprint (Phase 6 F4). Dev snapshots only.
 *
 *   npx tsx bench/exp/structure-eval.ts --old <dir> --new <dir> --manifest <manifest.json> [--out <file.json>]
 *
 * `--old` / `--new` hold <id>.json snapshots ({ id, url, html }) of the same pages captured at two
 * different times. Prints (nothing is written unless --out is given):
 *   1. structural similarity of the same page over time vs content change (the reuse opportunity),
 *   2. same-host different-page pairs and different-host pairs,
 *   3. false reuse: for every gold extraction field present in BOTH snapshots, derive a CSS selector
 *      on the old page, fingerprint the old page with it, then ask reuseDecision about the new page
 *      and check whether running the selector on the new page still returns the gold value.
 *      A sweep over (REUSE_MIN, HEAL_MIN) thresholds follows.
 *
 * Never point --old/--new at a sealed holdout. No corpus content is printed beyond ids and numbers.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as cheerio from "cheerio";
import { contentHash } from "../../packages/core/src/content-hash.js";
import { htmlToMarkdown } from "../../packages/core/src/markdown.js";
import { runExtractTool } from "../../packages/core/src/extract.js";
import {
  structureFingerprint,
  structureDiff,
  reuseDecision,
  REUSE_MIN_SIMILARITY,
  HEAL_MIN_SIMILARITY,
  type StructureFingerprint,
} from "../../packages/core/src/dom-structure.js";
import type { ToolDef } from "../../packages/shared/src/schema.js";

/** Minimal DOM element shape (cheerio does not export domhandler types). */
interface El {
  type: string;
  name: string;
  attribs?: Record<string, string>;
  parent: El | null;
}

interface Snap {
  id: string;
  url: string;
  html: string;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function load(dir: string): Map<string, Snap> {
  const out = new Map<string, Snap>();
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as Snap;
    if (typeof j.html === "string") out.set(j.id ?? f.replace(/\.json$/, ""), j);
  }
  return out;
}

function quantiles(xs: number[]): string {
  if (xs.length === 0) return "n=0";
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!.toFixed(3);
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return `n=${xs.length} mean=${mean.toFixed(3)} min=${q(0)} p10=${q(0.1)} p25=${q(0.25)} p50=${q(0.5)} p75=${q(0.75)} p90=${q(0.9)} max=${q(1)}`;
}

function hostOf(u: string): string {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

// ---- selector derivation (parse5 tree, the one runExtractTool uses) ----------------------------

const norm = (t: string) => t.replace(/\s+/g, " ").trim();

function stableClasses(el: El): string[] {
  return (el.attribs?.class ?? "")
    .split(/\s+/)
    .filter((c) => /^[A-Za-z][A-Za-z-]{2,30}$/.test(c) && !/^(active|selected|open|show|hidden|current)$/.test(c))
    .slice(0, 2);
}

function segment(el: El): string {
  const id = el.attribs?.id;
  if (id && /^[A-Za-z][\w-]{1,40}$/.test(id) && !/\d{3,}/.test(id)) return `#${id}`;
  return el.name + stableClasses(el).map((c) => `.${c}`).join("");
}

/** Shortest unique selector (ancestor chain, child combinators) for the element whose text is `value`. */
function deriveSelector(html: string, value: string): string | undefined {
  const $ = cheerio.load(html);
  const target = norm(value);
  const cands: El[] = [];
  $("body *").each((_, el) => {
    if (el.type !== "tag" || ["script", "style", "noscript"].includes(el.name)) return;
    if (norm($(el).text()) !== target) return;
    // innermost only
    const inner = $(el).children().filter((__, c) => norm($(c).text()) === target).length;
    if (inner === 0) cands.push(el as unknown as El);
  });
  if (cands.length === 0 || cands.length > 3) return undefined;
  for (const el of cands) {
    const chain: string[] = [];
    let cur: El | null = el;
    while (cur && cur.type === "tag" && cur.name !== "body" && cur.name !== "html") {
      chain.unshift(segment(cur));
      const sel = chain.join(" > ");
      try {
        const m = $(sel);
        if (m.length === 1 && norm(m.text()) === target) return sel;
      } catch {
        return undefined;
      }
      if (chain[0]!.startsWith("#")) break;
      cur = cur.parent as El | null;
    }
  }
  return undefined;
}

function toolFor(sel: string): ToolDef {
  return {
    name: "t",
    description: "",
    inputSchema: {},
    _ghost_meta: {
      domain: "x",
      url_pattern: "/",
      version: 1,
      generated_at: "",
      type: "extract",
      selectors: { f: { primary: { method: "by_context", selector: sel, confidence: 1 }, fallbacks: [] } },
    },
  } as ToolDef;
}

type Decision = "reuse" | "heal" | "regenerate";
function decide(sim: number, reason: string, reuseMin: number, healMin: number, depsOk: boolean | undefined): Decision {
  if (reason === "identical") return "reuse";
  if (depsOk === true) return "reuse";
  if (depsOk === false) return sim >= healMin ? "heal" : "regenerate";
  return sim >= reuseMin ? "reuse" : sim >= healMin ? "heal" : "regenerate";
}

function main() {
  const oldDir = arg("old");
  const newDir = arg("new");
  const manifestPath = arg("manifest");
  if (!oldDir || !newDir) {
    console.error("usage: structure-eval --old <dir> --new <dir> [--manifest <manifest.json>] [--no-deps] [--out file]");
    process.exit(2);
  }
  if (/holdout/i.test(oldDir) || /holdout/i.test(newDir)) {
    console.error("refusing: holdout is sealed");
    process.exit(2);
  }
  const olds = load(oldDir);
  const news = load(newDir);
  const ids = [...news.keys()].filter((id) => olds.has(id));
  console.log(`pairs: ${ids.length}  (thresholds in code: reuse>=${REUSE_MIN_SIMILARITY} heal>=${HEAL_MIN_SIMILARITY})`);

  // 1. same page over time
  const fpOld = new Map<string, StructureFingerprint>();
  const fpNew = new Map<string, StructureFingerprint>();
  let tFp = 0;
  for (const id of ids) {
    const t = performance.now();
    fpOld.set(id, structureFingerprint(olds.get(id)!.html));
    fpNew.set(id, structureFingerprint(news.get(id)!.html));
    tFp += performance.now() - t;
  }
  console.log(`fingerprint time: ${(tFp / (ids.length * 2)).toFixed(2)} ms/page`);
  const rows = ids.map((id) => {
    const a = olds.get(id)!;
    const b = news.get(id)!;
    const htmlChanged = contentHash(a.html) !== contentHash(b.html);
    const textChanged = contentHash(htmlToMarkdown(a.html)) !== contentHash(htmlToMarkdown(b.html));
    const d = structureDiff(fpOld.get(id)!, fpNew.get(id)!);
    return { id, htmlChanged, textChanged, sim: d.similarity, same: fpOld.get(id)!.root === fpNew.get(id)!.root };
  });
  console.log("\n== same page over time ==");
  console.log("similarity (all):          ", quantiles(rows.map((r) => r.sim)));
  const textChanged = rows.filter((r) => r.textChanged);
  console.log("content (markdown) changed:", `${textChanged.length}/${rows.length}`);
  console.log("  of which structure IDENTICAL:", `${textChanged.filter((r) => r.same).length}`);
  for (const t of [0.99, 0.95, 0.9, 0.8, 0.5]) {
    console.log(`  of which similarity >= ${t}:`.padEnd(36), `${textChanged.filter((r) => r.sim >= t).length}`);
  }
  console.log("html bytes changed:", `${rows.filter((r) => r.htmlChanged).length}`, " identical structure overall:", rows.filter((r) => r.same).length);
  console.log("similarity of content-changed:", quantiles(textChanged.map((r) => r.sim)));

  // 2. same host different page / different host (new snapshots)
  const byHost = new Map<string, string[]>();
  for (const id of ids) {
    const h = hostOf(news.get(id)!.url);
    if (h) byHost.set(h, [...(byHost.get(h) ?? []), id]);
  }
  const sameHost: number[] = [];
  for (const group of byHost.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        sameHost.push(structureDiff(fpNew.get(group[i]!)!, fpNew.get(group[j]!)!).similarity);
      }
    }
  }
  const diffHost: number[] = [];
  let seed = 42;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let k = 0; k < 4000; k++) {
    const a = ids[Math.floor(rnd() * ids.length)]!;
    const b = ids[Math.floor(rnd() * ids.length)]!;
    if (a === b || hostOf(news.get(a)!.url) === hostOf(news.get(b)!.url)) continue;
    diffHost.push(structureDiff(fpNew.get(a)!, fpNew.get(b)!).similarity);
  }
  console.log("\n== same host, different page ==\n", quantiles(sameHost));
  console.log("\n== different sites ==\n", quantiles(diffHost));
  const hostsWith2 = [...byHost.values()].filter((g) => g.length >= 2).length;
  console.log(`(hosts with >=2 pages: ${hostsWith2})`);

  // 3. tool-level false reuse
  if (!manifestPath) return;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    entries: Array<{ id: string; gold: { extraction?: { fields: Record<string, string> } } }>;
  };
  interface ToolRow {
    id: string;
    field: string;
    sim: number;
    reason: string;
    depsOk: boolean | undefined;
    structureSame: boolean;
    ok: boolean;
    healedOk: boolean;
  }
  const trows: ToolRow[] = [];
  let candidates = 0;
  let noSelector = 0;
  let notInBoth = 0;
  for (const e of manifest.entries) {
    const fields = e.gold.extraction?.fields;
    const o = olds.get(e.id);
    const n = news.get(e.id);
    if (!fields || !o || !n) continue;
    for (const [field, value] of Object.entries(fields)) {
      if (typeof value !== "string" || value.trim().length < 3) continue;
      candidates++;
      const sel = deriveSelector(o.html, value);
      if (!sel) {
        noSelector++;
        continue;
      }
      if (!norm(cheerio.load(n.html)("body").text()).includes(norm(value))) {
        notInBoth++;
        continue;
      }
      const stored = structureFingerprint(o.html, { selectors: [sel] });
      const r = reuseDecision(stored, n.html, [sel]);
      const res = runExtractTool(toolFor(sel), n.html);
      const got = (res.fields.f ?? []).map(norm);
      const depsOk = r.depsChecked === undefined ? undefined : r.depsUnchanged === r.depsChecked;
      // "ok": the stored selector, run as-is (heal off for the strict view), returns the gold value
      const direct = (() => {
        try {
          return cheerio.load(n.html)(sel).map((_, el) => norm(cheerio.load(n.html)(el).text())).get();
        } catch {
          return [];
        }
      })();
      trows.push({
        id: e.id,
        field,
        sim: r.similarity,
        reason: r.reason,
        depsOk,
        structureSame: stored.root === structureFingerprint(n.html).root,
        ok: direct.length === 1 && direct[0] === norm(value),
        healedOk: got.length === 1 && got[0] === norm(value),
      });
    }
  }
  console.log(`\n== tool-level (gold fields): candidates=${candidates} noSelector=${noSelector} valueNotInNewPage=${notInBoth} evaluated=${trows.length} ==`);
  console.log(`selector still returns gold value on new page: ${trows.filter((t) => t.ok).length}/${trows.length}`);
  console.log(`structure identical: ${trows.filter((t) => t.structureSame).length}; depsUnchanged: ${trows.filter((t) => t.depsOk === true).length}; depsChanged: ${trows.filter((t) => t.depsOk === false).length}; noDeps: ${trows.filter((t) => t.depsOk === undefined).length}`);
  console.log("\nreuseMin healMin | reuse (wrong) | heal (ok-as-is) | regenerate (ok-as-is)   [wrong = selector as stored returns something other than the gold value]");
  for (const reuseMin of [0.99, 0.97, 0.95, 0.9, 0.85, 0.8]) {
    for (const healMin of [0.5, 0.3]) {
      const c = { reuse: [0, 0], heal: [0, 0], regenerate: [0, 0] } as Record<Decision, [number, number]>;
      for (const t of trows) {
        const d = decide(t.sim, t.reason, reuseMin, healMin, process.argv.includes("--no-deps") ? undefined : t.depsOk);
        c[d][0]++;
        if (d === "reuse" ? !t.ok : t.ok) c[d][1]++;
      }
      console.log(
        `${reuseMin.toFixed(2)}   ${healMin.toFixed(2)}   | ${c.reuse[0]} (${c.reuse[1]}) | ${c.heal[0]} (${c.heal[1]}) | ${c.regenerate[0]} (${c.regenerate[1]})`,
      );
    }
  }

  // 4. cross-page: a selector learned on page A, decision for page B (same host: template reuse; other host: should not reuse)
  const gold = new Map<string, Record<string, string>>();
  for (const e of manifest.entries) if (e.gold.extraction?.fields) gold.set(e.id, e.gold.extraction.fields);
  const selCache = new Map<string, string | undefined>();
  const learn = (id: string, field: string, value: string): { sel: string; fp: StructureFingerprint } | undefined => {
    const k = id + "\u0000" + field;
    if (!selCache.has(k)) selCache.set(k, deriveSelector(news.get(id)!.html, value));
    const sel = selCache.get(k);
    return sel ? { sel, fp: structureFingerprint(news.get(id)!.html, { selectors: [sel] }) } : undefined;
  };
  const pairsFor = (kind: "same" | "other"): ToolRow[] => {
    const out: ToolRow[] = [];
    const pairs: Array<[string, string]> = [];
    if (kind === "same") {
      for (const g of byHost.values()) for (const a of g) for (const b of g) if (a !== b) pairs.push([a, b]);
    } else {
      for (let k = 0; k < 3000 && pairs.length < 1500; k++) {
        const a = ids[Math.floor(rnd() * ids.length)]!;
        const b = ids[Math.floor(rnd() * ids.length)]!;
        if (a !== b && hostOf(news.get(a)!.url) !== hostOf(news.get(b)!.url)) pairs.push([a, b]);
      }
    }
    for (const [a, b] of pairs) {
      const ga = gold.get(a);
      const gb = gold.get(b);
      if (!ga || !gb) continue;
      for (const [field, va] of Object.entries(ga)) {
        const vb = gb[field];
        if (typeof va !== "string" || typeof vb !== "string" || va.trim().length < 3 || vb.trim().length < 3) continue;
        const l = learn(a, field, va);
        if (!l) continue;
        const r = reuseDecision(l.fp, news.get(b)!.html, [l.sel]);
        let direct: string[] = [];
        try {
          const $b = cheerio.load(news.get(b)!.html);
          direct = $b(l.sel).map((_, el) => norm($b(el).text())).get();
        } catch {
          /* invalid selector on B */
        }
        out.push({
          id: `${a}->${b}`,
          field,
          sim: r.similarity,
          reason: r.reason,
          depsOk: r.depsChecked === undefined ? undefined : r.depsUnchanged === r.depsChecked,
          structureSame: l.fp.root === structureFingerprint(news.get(b)!.html).root,
          ok: direct.length === 1 && direct[0] === norm(vb),
          healedOk: false,
        });
      }
    }
    return out;
  };
  for (const kind of ["same", "other"] as const) {
    const rs = pairsFor(kind);
    console.log(`\n== cross-page tools (${kind === "same" ? "same host, other page" : "other host"}): n=${rs.length}, selector right on B as stored: ${rs.filter((t) => t.ok).length} ==`);
    if (rs.length === 0) continue;
    console.log("reuseMin healMin | reuse (wrong) | heal (ok-as-is) | regenerate (ok-as-is)");
    for (const reuseMin of [0.99, 0.97, 0.95, 0.9, 0.8]) {
      for (const healMin of [0.5, 0.3]) {
        const c = { reuse: [0, 0], heal: [0, 0], regenerate: [0, 0] } as Record<Decision, [number, number]>;
        for (const t of rs) {
          const d = decide(t.sim, t.reason, reuseMin, healMin, process.argv.includes("--no-deps") ? undefined : t.depsOk);
          c[d][0]++;
          if (d === "reuse" ? !t.ok : t.ok) c[d][1]++;
        }
        console.log(`${reuseMin.toFixed(2)}   ${healMin.toFixed(2)}   | ${c.reuse[0]} (${c.reuse[1]}) | ${c.heal[0]} (${c.heal[1]}) | ${c.regenerate[0]} (${c.regenerate[1]})`);
      }
    }
  }

  const out = arg("out");
  if (out) fs.writeFileSync(out, JSON.stringify({ rows, trows }, null, 1));
}

main();

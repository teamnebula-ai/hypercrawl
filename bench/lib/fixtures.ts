/** Fixture loaders. Each suite's fixture layout is documented in bench/README.md. */
import * as path from "node:path";
import { FIXTURES_DIR, listDir, readJson, readText } from "./util.js";
import type { ToolDef } from "../adapters.js";

export interface BlockFixture {
  id: string;
  html: string;
  status: number;
  label: "blocked" | "ok";
  /** `dev` fixtures may be tuned on; `heldout` fixtures only measure generalisation. */
  split: Split;
  note: string;
}

export type Split = "dev" | "heldout";

function splitOf(v: unknown, where: string): Split {
  if (v === undefined || v === "dev") return "dev";
  if (v === "heldout") return "heldout";
  throw new Error(`${where}: split must be "dev" or "heldout", got ${String(v)}`);
}

export function loadBlockFixtures(): BlockFixture[] {
  const out: BlockFixture[] = [];
  for (const dirLabel of ["blocked", "ok"] as const) {
    const dir = path.join(FIXTURES_DIR, "blocks", dirLabel);
    for (const f of listDir(dir).filter((n) => n.endsWith(".html"))) {
      const base = f.slice(0, -5);
      const meta = readJson<{ status: number; label: "blocked" | "ok"; split?: string; note: string }>(path.join(dir, `${base}.json`));
      if (meta.label !== dirLabel) throw new Error(`blocks/${dirLabel}/${base}: label ${meta.label} disagrees with directory`);
      const split = splitOf(meta.split, `blocks/${dirLabel}/${base}`);
      out.push({ id: `${dirLabel}/${base}`, html: readText(path.join(dir, f)), ...meta, split });
    }
  }
  return out;
}

export interface DataIntentFixture {
  id: string;
  html: string;
  url: string;
  needle: string;
  replay?: { ok: boolean; status: number; data: unknown };
  gold: { success: boolean; relevant: string[]; boilerplate?: string[] };
  note: string;
}

export function loadDataIntentFixtures(): DataIntentFixture[] {
  const dir = path.join(FIXTURES_DIR, "data-intent");
  return listDir(dir)
    .filter((n) => n.endsWith(".html"))
    .map((f) => {
      const id = f.slice(0, -5);
      const meta = readJson<Omit<DataIntentFixture, "id" | "html">>(path.join(dir, `${id}.json`));
      return { id, html: readText(path.join(dir, f)), ...meta };
    });
}

export interface FieldGold {
  single: boolean;
  /** Expected value(s); null means the field is absent and the right answer is to abstain. */
  gold: string | string[] | null;
}

export interface ExtractionFixture {
  id: string;
  url: string;
  note: string;
  split: Split;
  original: string;
  redesigned: string;
  tool: ToolDef;
  fields: Record<string, FieldGold>;
}

export function loadExtractionFixtures(): ExtractionFixture[] {
  const root = path.join(FIXTURES_DIR, "extraction");
  return listDir(root).map((id) => {
    const dir = path.join(root, id);
    const c = readJson<{ url: string; note: string; split?: string; tool: ToolDef; fields: Record<string, FieldGold> }>(
      path.join(dir, "case.json"),
    );
    return {
      id,
      ...c,
      split: splitOf(c.split, `extraction/${id}`),
      original: readText(path.join(dir, "original.html")),
      redesigned: readText(path.join(dir, "redesigned.html")),
    };
  });
}

export interface CompactTool {
  name: string;
  selectors: Record<string, { primary: string; fallbacks?: string[] }>;
}

export interface ToolgenFixture {
  id: string;
  url: string;
  note: string;
  html: string;
  fields: Record<string, FieldGold>;
  /** Raw model output (used verbatim) — for fenced / truncated responses. */
  llmRaw?: string;
  /** Compact tool spec expanded into a well-formed `{tools:[...]}` response. */
  llmTools?: CompactTool[];
  /** Response for any follow-up (repair) call. Absent: the model repeats its first answer. */
  repairTools?: CompactTool[];
}

export function loadToolgenFixtures(): ToolgenFixture[] {
  const dir = path.join(FIXTURES_DIR, "toolgen");
  return listDir(dir)
    .filter((n) => n.endsWith(".html"))
    .map((f) => {
      const id = f.slice(0, -5);
      const meta = readJson<Omit<ToolgenFixture, "id" | "html">>(path.join(dir, `${id}.json`));
      return { id, html: readText(path.join(dir, f)), ...meta };
    });
}

/**
 * Suite 4 — toolgen validity. generateTemplate runs against a fake LlmClient that
 * returns canned JSON with good, broken and over-broad selectors. Every selector
 * the generator SHIPS (primary + fallbacks, across all extract tools) is checked
 * against the page it was generated from:
 *
 *   zeroMatch  matches no element (or is invalid CSS)
 *   overBroad  matches >1 element for a single-value field
 *
 * fieldRecall guards against "fixing" this by dropping everything: the fraction of
 * gold fields whose shipped selector chain resolves to the gold value.
 */
import { load, type CheerioAPI } from "cheerio";
import { runToolgen, type LlmClient, type Template } from "../adapters.js";
import { loadToolgenFixtures, type CompactTool, type ToolgenFixture } from "../lib/fixtures.js";
import type { SuiteResult } from "../lib/types.js";
import { errMsg, ratio } from "../lib/util.js";
import { scoreField } from "./extraction-heal.js";

function expandTools(fx: ToolgenFixture, tools: CompactTool[]): string {
  const u = new URL(fx.url);
  return JSON.stringify({
    tools: tools.map((t) => ({
      name: t.name,
      description: `${t.name} for ${u.hostname}`,
      inputSchema: { type: "object", properties: {} },
      _ghost_meta: {
        domain: u.hostname,
        url_pattern: `${u.hostname}${u.pathname}`,
        type: "extract",
        version: 1,
        generated_at: "2026-01-01T00:00:00.000Z",
        selectors: Object.fromEntries(
          Object.entries(t.selectors).map(([field, s]) => [
            field,
            {
              primary: { method: "by_context", selector: s.primary, confidence: 0.9 },
              fallbacks: (s.fallbacks ?? []).map((sel, i) => ({
                method: "by_context",
                selector: sel,
                confidence: Math.max(0.1, 0.7 - i * 0.1),
              })),
            },
          ]),
        ),
      },
    })),
  });
}

/** A deterministic fake model: first call gets the canned answer, later calls the repair answer. */
class CannedLlm implements LlmClient {
  calls = 0;
  constructor(private readonly first: string, private readonly repair: string) {}
  async complete(): Promise<string> {
    this.calls++;
    return this.calls === 1 ? this.first : this.repair;
  }
}

function countMatches($: CheerioAPI, selector: string): number {
  try {
    return $(selector).length;
  } catch {
    return 0;
  }
}

/** Mirror resolveSelector: primary first, then fallbacks by confidence; first with a match wins. */
function resolveValues(
  $: CheerioAPI,
  set: { primary: { selector: string; confidence: number }; fallbacks: { selector: string; confidence: number }[] },
): string[] | undefined {
  const ranked = [set.primary, ...[...set.fallbacks].sort((a, b) => b.confidence - a.confidence)];
  for (const s of ranked) {
    if (countMatches($, s.selector) > 0) {
      return $(s.selector)
        .map((_, el) => $(el).text().trim())
        .get()
        .filter((t: string) => t.length > 0);
    }
  }
  return undefined;
}

export async function runToolgenValidity(): Promise<SuiteResult> {
  const t0 = performance.now();
  const fixtures = loadToolgenFixtures();
  let shipped = 0, zeroMatch = 0, overBroad = 0, goldFields = 0, correctFields = 0, errors = 0, llmCalls = 0;
  const cases: SuiteResult["cases"] = [];
  for (const fx of fixtures) {
    const first = fx.llmRaw ?? expandTools(fx, fx.llmTools ?? []);
    const repair = fx.repairTools ? expandTools(fx, fx.repairTools) : first;
    const llm = new CannedLlm(first, repair);
    const $ = load(fx.html);
    for (const g of Object.values(fx.fields)) if (g.gold !== null) goldFields++;
    let template: Template;
    try {
      template = await runToolgen(fx.url, fx.html, llm);
    } catch (e) {
      // Refusing to ship anything is valid (no bad selectors), but earns no recall.
      errors++;
      llmCalls += llm.calls;
      cases.push({ id: fx.id, error: errMsg(e), llmCalls: llm.calls });
      continue;
    }
    llmCalls += llm.calls;
    const bad: Array<{ field: string; selector: string; matches: number }> = [];
    const resolved: Record<string, string[] | undefined> = {};
    let caseShipped = 0;
    for (const tool of template.tools) {
      const meta = tool._ghost_meta;
      if (!("selectors" in meta)) continue;
      for (const [field, set] of Object.entries(meta.selectors)) {
        const single = fx.fields[field]?.single ?? true;
        for (const sel of [set.primary, ...set.fallbacks]) {
          caseShipped++;
          const n = countMatches($, sel.selector);
          if (n === 0) {
            zeroMatch++;
            bad.push({ field, selector: sel.selector, matches: 0 });
          } else if (single && n > 1) {
            overBroad++;
            bad.push({ field, selector: sel.selector, matches: n });
          }
        }
        if (resolved[field] === undefined) resolved[field] = resolveValues($, set);
      }
    }
    shipped += caseShipped;
    let caseCorrect = 0;
    for (const [field, gold] of Object.entries(fx.fields)) {
      if (gold.gold === null) continue;
      if (scoreField(gold, resolved[field]) === "correct") caseCorrect++;
    }
    correctFields += caseCorrect;
    cases.push({ id: fx.id, shipped: caseShipped, bad, correctFields: caseCorrect, llmCalls: llm.calls });
  }
  const badSelectors = zeroMatch + overBroad;
  return {
    name: "toolgen-validity",
    metrics: {
      fixtures: fixtures.length,
      shippedSelectors: shipped,
      badSelectors,
      zeroMatch,
      overBroad,
      badRate: ratio(badSelectors, shipped),
      goldFields,
      correctFields,
      fieldRecall: ratio(correctFields, goldFields),
      llmCalls,
      errors,
    },
    cases,
    durationMs: Math.round(performance.now() - t0),
  };
}

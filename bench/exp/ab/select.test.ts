import { describe, expect, it } from "vitest";
import type { ExpGold, Stratum } from "../types.js";
import { browserRoutedFromH2h, selectAbReadPages } from "./select.js";

function page(i: number, stratum: Stratum, expectSuccess: boolean | null, host = `h${i}.example.test`): ExpGold {
  return {
    pageId: `${stratum}-${i}`, url: `https://${host}/p/${i}`, split: "dev", stratum, labelledHash: "h",
    read: { key: ["a"] },
    ...(expectSuccess === null ? {} : { data: { needle: `n${i}`, expectSuccess } }),
    status: { read: "agreed", ...(expectSuccess === null ? {} : { data: "agreed" }) }, labellers: [],
  };
}

describe("selectAbReadPages", () => {
  const gold: ExpGold[] = [];
  for (let i = 0; i < 30; i++) gold.push(page(i, "spa", i % 3 === 0));
  for (let i = 30; i < 70; i++) gold.push(page(i, "challenge", i % 2 === 0));
  for (let i = 70; i < 90; i++) gold.push(page(i, "listing", i % 4 !== 0 ? true : null));
  for (let i = 90; i < 130; i++) gold.push(page(i, "article", true));

  it("takes browser classes plus the h2h browser-routed pages, success-expected pages first", () => {
    const routed = new Set(["article-95", "article-96"]);
    const sel = selectAbReadPages(gold, routed, { n: 60 });
    expect(sel).toHaveLength(60);
    for (const s of sel) expect(["spa", "challenge", "listing"].includes(s.stratum) || routed.has(s.pageId)).toBe(true);
    expect(sel.some((s) => s.pageId === "article-95")).toBe(true);
    expect(sel.some((s) => s.pageId === "article-100")).toBe(false);
    const expecting = gold.filter((x) => (["spa", "challenge", "listing"].includes(x.stratum) || routed.has(x.pageId)) && x.data?.expectSuccess).length;
    const firstK = sel.slice(0, expecting);
    expect(firstK.every((s) => s.data?.expectSuccess === true)).toBe(true);
    expect(sel.map((s) => s.reason)).toContain("h2h-browser-routed");
  });

  it("is deterministic and returns every candidate when n exceeds them", () => {
    const a = selectAbReadPages(gold, new Set(), { n: 60, seed: 3 });
    const b = selectAbReadPages(gold, new Set(), { n: 60, seed: 3 });
    expect(a.map((x) => x.pageId)).toEqual(b.map((x) => x.pageId));
    expect(selectAbReadPages(gold, new Set(), { n: 500 })).toHaveLength(90);
  });

  it("refuses holdout gold", () => {
    expect(() => selectAbReadPages([{ ...page(1, "spa", true), split: "holdout" }], new Set())).toThrow(/holdout/);
  });
});

describe("browserRoutedFromH2h", () => {
  it("returns read pages where hypercrawl_read was called without public=true", () => {
    const rows = [
      { kind: "read", taskId: "read.spa-a", calls: [{ tool: "hypercrawl_read", args: { url: "u", public: true } }, { tool: "hypercrawl_read", args: { url: "u" } }] },
      { kind: "read", taskId: "read.article-b", calls: [{ tool: "hypercrawl_read", args: { url: "u", public: true } }] },
      { kind: "action", taskId: "act.x.post.v1", calls: [{ tool: "hypercrawl_read", args: { url: "u" } }] },
    ];
    expect([...browserRoutedFromH2h(rows)]).toEqual(["spa-a"]);
  });
});

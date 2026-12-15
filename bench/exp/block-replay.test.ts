import { describe, expect, it } from "vitest";
import { replayRows } from "./block-replay.js";
import type { ExpGold } from "./types.js";

const gold = (id: string, blockStatus = "agreed"): ExpGold => ({
  pageId: id,
  url: `https://${id}.example.com/`,
  split: "dev",
  stratum: "product",
  labelledHash: "h",
  block: { blocked: id === "b" },
  status: { block: blockStatus },
  labellers: ["haiku", "haiku"],
});

describe("block replay on the labelled snapshot", () => {
  it("scores the detector on the rendered html when present, else the plain html, with the matching status", () => {
    const raws: Record<string, { status: number; html: string; rendered?: { status?: number; html: string } }> = {
      a: { status: 200, html: "<p>plain a</p>" },
      b: { status: 200, html: "<p>plain b</p>", rendered: { status: 403, html: "<p>challenge</p>" } },
    };
    const seen: [string, number | undefined][] = [];
    const rows = replayRows([gold("a"), gold("b")], (id) => raws[id] ?? null, (html, status) => {
      seen.push([html, status]);
      return html.includes("challenge");
    }, "B-branch");
    expect(seen).toEqual([["<p>plain a</p>", 200], ["<p>challenge</p>", 403]]);
    expect(rows.map((r) => [r.pageId, r.blocked, r.round, r.arm])).toEqual([["a", false, 0, "B-branch"], ["b", true, 0, "B-branch"]]);
    expect(rows[0]).toMatchObject({ markdown: null, data: null, fields: null, browserSeconds: 0 });
  });
  it("skips pages without a scorable block task or without a snapshot", () => {
    const rows = replayRows([gold("a", "excluded:x"), gold("c")], () => null, () => false, "A-main");
    expect(rows).toEqual([]);
  });
  it("records a detector crash as an error row", () => {
    const rows = replayRows([gold("a")], () => ({ status: 200, html: "x" }), () => { throw new Error("boom"); }, "A-main");
    expect(rows[0]).toMatchObject({ blocked: null, error: "boom" });
  });
});

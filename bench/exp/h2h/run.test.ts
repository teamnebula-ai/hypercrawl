import { describe, expect, it } from "vitest";
import { coverageNotes, parseRunArgs } from "./run.js";

describe("parseRunArgs", () => {
  it("refuses gold from any holdout set", () => {
    for (const g of ["/d/holdout/gold.json", "/d/holdout2/gold.json"]) {
      expect(() => parseRunArgs(["--driver", "router", "--out", "/tmp/o", "--gold", g])).toThrow(/holdout/);
    }
    expect(parseRunArgs(["--driver", "router", "--out", "/tmp/o", "--gold", "/d/dev/gold.json"]).gold).toBe("/d/dev/gold.json");
  });
});

describe("coverageNotes", () => {
  it("counts plans from planner templates per template and no longer claims the planner lacks them", () => {
    const row = (taskId: string, templateId: string) => ({
      driver: "router" as const, taskId, kind: "read" as const, ran: true, success: true, confidentWrong: false, latencyMs: 1, toolCalls: 1,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, usd: 0, why: "",
      plan: { source: "template" as const, templateId, decisions: [] },
    });
    const notes = coverageNotes([row("read.a", "single_page_read"), row("read.b", "single_page_read"), row("act.c", "action_script")]);
    expect(notes[0]).toMatch(/3\/3 tasks from planner templates/);
    expect(notes[0]).toMatch(/single_page_read 2/);
    expect(notes[0]).toMatch(/action_script 1/);
    expect(notes.join("\n")).not.toMatch(/has no filter op|map\.urls\.1/);
  });
});

describe("parseRunArgs: --block-scoring", () => {
  const base = ["--driver", "router", "--out", "/tmp/o", "--gold", "/d/dev/gold.json"];
  it("defaults to strict only; accepts browser-readable; refuses anything else", () => {
    expect(parseRunArgs(base).blockScoring).toBe("strict");
    expect(parseRunArgs([...base, "--block-scoring", "browser-readable"]).blockScoring).toBe("browser-readable");
    expect(() => parseRunArgs([...base, "--block-scoring", "lenient"])).toThrow(/block-scoring/);
  });
});

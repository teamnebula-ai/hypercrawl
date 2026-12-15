import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ArmResult, ExpGold } from "../types.js";
import { abEvidence, computeFalseRefusals, liveEvidence, liveNeedleReturned, refusalCode, runRefusalEval } from "./refusal.js";

const gold = (pageId: string, stratum: string, needle?: string): ExpGold => ({
  pageId, url: `https://www.${pageId}.test/x`, split: "dev", stratum: stratum as ExpGold["stratum"], labelledHash: "h",
  status: { block: "agreed", ...(needle ? { data: "agreed" } : {}) }, labellers: [], block: { blocked: false },
  ...(needle ? { data: { needle, expectSuccess: true } } : {}),
});
const row = (arm: ArmResult["arm"], pageId: string, o: Partial<ArmResult> = {}): ArmResult => ({
  arm, round: 1, pageId, url: `https://www.${pageId}.test/x`, startedAt: "", blocked: false, markdown: null, data: null,
  fields: null, latencyMs: 1, browserSeconds: 0, bytesFetched: 0, path: [], ...o,
});

describe("refusalCode", () => {
  it("takes the typed code of an error, BLOCKED for a blocked result, null otherwise", () => {
    expect(refusalCode(row("B-branch", "a", { error: "EMPTY: upstream answered 200 but..." }))).toBe("EMPTY");
    expect(refusalCode(row("B-branch", "a", { error: "APP_SHELL: shell" }))).toBe("APP_SHELL");
    expect(refusalCode(row("B-branch", "a", { error: "socket hang up" }))).toBe("UNTYPED");
    expect(refusalCode(row("B-branch", "a", { blocked: true, markdown: "x" }))).toBe("BLOCKED");
    expect(refusalCode(row("B-branch", "a", { markdown: "hello" }))).toBeNull();
    expect(refusalCode(row("B-branch", "a", { error: "" }))).toBeNull();
  });
});

describe("evidence", () => {
  it("a live row returns the needle in markdown or data, unless it errored or was blocked", () => {
    expect(liveNeedleReturned(row("C-readability", "a", { markdown: "The  Acme   Kettle is here" }), "Acme Kettle")).toBe(true);
    expect(liveNeedleReturned(row("A-main", "a", { data: { claimedSuccess: true, payload: '{"t":"Acme Kettle"}' } }), "Acme Kettle")).toBe(true);
    expect(liveNeedleReturned(row("A-main", "a", { markdown: "Acme Kettle", error: "EMPTY: x" }), "Acme Kettle")).toBe(false);
    expect(liveNeedleReturned(row("A-main", "a", { markdown: "Acme Kettle", blocked: true }), "Acme Kettle")).toBe(false);
    expect(liveNeedleReturned(row("A-main", "a", { markdown: "nothing" }), "Acme Kettle")).toBe(false);
  });
  it("tags live and agent-browser evidence with its source", () => {
    const g = new Map([["a", gold("a", "spa", "Acme Kettle")]]);
    expect(liveEvidence([row("C-readability", "a", { markdown: "Acme Kettle" }), row("B-branch", "b", { markdown: "Acme Kettle" })], g, "live-x")).toEqual([
      { source: "live-x:C-readability", pageId: "a", returnedNeedle: true },
    ]);
    expect(abEvidence([
      { pageId: "a", system: "agent-browser", form: "read", needle: true },
      { pageId: "a", system: "agent-browser", form: "text", needle: false },
      { pageId: "a", system: "hypercrawl", form: "markdown", needle: true, error: "APP_SHELL: x" },
    ], "ab-bench")).toEqual([
      { source: "ab-bench:agent-browser:read", pageId: "a", returnedNeedle: true },
      { source: "ab-bench:agent-browser:text", pageId: "a", returnedNeedle: false },
    ]);
  });
});

describe("computeFalseRefusals", () => {
  const golds = [gold("a", "spa", "N1"), gold("b", "spa", "N2"), gold("c", "challenge", "N3"), gold("d", "article", "N4"), gold("e", "article")];
  const subject = [
    row("B-branch", "a", { error: "APP_SHELL: x" }), // refused, evidence -> false refusal
    row("B-branch", "b", { error: "EMPTY: x" }), // refused, no evidence -> not counted
    row("B-branch", "c", { blocked: true }), // refused, evidence from two sources
    row("B-branch", "d", { markdown: "N4" }), // served
    row("B-branch", "e", { error: "EMPTY: x" }), // no gold needle -> ineligible
  ];
  const evidence = [
    { source: "live-1:C-readability", pageId: "a", returnedNeedle: true },
    { source: "live-1:C-readability", pageId: "b", returnedNeedle: false },
    { source: "ab:agent-browser:read", pageId: "c", returnedNeedle: true },
    { source: "live-2:A-main", pageId: "c", returnedNeedle: true },
    { source: "live-1:C-readability", pageId: "d", returnedNeedle: true },
  ];
  const r = computeFalseRefusals({ gold: golds, subject: { name: "live-p7snap:B-branch", rows: subject }, evidence }, { resamples: 300 });

  it("counts refusals on pages where some other arm or tool returned the needle", () => {
    expect(r).toMatchObject({ eval: "refusal", subject: "live-p7snap:B-branch", pages: 5, withNeedle: 4, eligible: 3, refused: 4, falseRefusals: 2 });
    expect(r.rate.value).toBeCloseTo(2 / 3);
    expect(r.rateOfPages.value).toBeCloseTo(2 / 5);
    expect(r.rate.lo).not.toBeNull();
  });
  it("breaks down by page class and by error code", () => {
    expect(r.byStratum.spa).toMatchObject({ eligible: 1, falseRefusals: 1 });
    expect(r.byStratum.challenge).toMatchObject({ eligible: 1, falseRefusals: 1 });
    expect(r.byStratum.article).toMatchObject({ eligible: 1, falseRefusals: 0 });
    expect(r.byCode).toEqual({ APP_SHELL: 1, BLOCKED: 1 });
  });
  it("lists the worst pages as hosts only, most evidence first", () => {
    expect(r.worst).toEqual([
      { host: "c.test", stratum: "challenge", code: "BLOCKED", evidenceSources: 2 },
      { host: "a.test", stratum: "spa", code: "APP_SHELL", evidenceSources: 1 },
    ]);
    expect(JSON.stringify(r)).not.toMatch(/https?:|N1|N3/);
  });
});

describe("runRefusalEval", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

  it("reads gold, live runs and agent-browser reads from disk and reports each subject arm", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "ref-"));
    dirs.push(d);
    fs.writeFileSync(path.join(d, "gold.json"), JSON.stringify([gold("a", "spa", "N1"), gold("b", "docs", "N2")]));
    const run = (name: string, rows: ArmResult[]) => { fs.mkdirSync(path.join(d, name)); fs.writeFileSync(path.join(d, name, "round-1.jsonl"), rows.map((x) => JSON.stringify(x)).join("\n")); };
    run("live-new", [row("B-branch", "a", { error: "APP_SHELL: x" }), row("A-main", "a", { markdown: "N1" }), row("B-branch", "b", { markdown: "N2" }), row("A-main", "b", { error: "EMPTY: y" })]);
    run("live-old", [row("C-readability", "b", { markdown: "N2" })]);
    run("live-broken", [row("C-readability", "a", { markdown: "N1" })]);
    fs.writeFileSync(path.join(d, "ab.jsonl"), JSON.stringify({ pageId: "a", system: "agent-browser", form: "read", needle: true }));
    const out = runRefusalEval({
      goldPath: path.join(d, "gold.json"), devDir: d, subjectRun: "live-new", subjectArms: ["B-branch", "A-main"],
      abReads: [`ab=${path.join(d, "ab.jsonl")}`], excludeRuns: ["live-broken"], resamples: 100,
    });
    expect(out.evidenceSources).toEqual(["ab:agent-browser:read", "live-new:A-main", "live-new:B-branch", "live-old:C-readability"]);
    expect(out.subjects["B-branch"]).toMatchObject({ eligible: 2, falseRefusals: 1, byCode: { APP_SHELL: 1 } });
    expect(out.subjects["A-main"]).toMatchObject({ eligible: 2, falseRefusals: 1, byCode: { EMPTY: 1 } });
    expect(out.excludedRuns).toEqual(["live-broken"]);
  });
  it("refuses holdout paths", () => {
    expect(() => runRefusalEval({ goldPath: "/x/holdout/gold.json", devDir: "/x", subjectRun: "r", subjectArms: ["B-branch"], abReads: [] })).toThrow(/holdout/);
  });
});

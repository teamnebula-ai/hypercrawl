import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LlmRunner } from "../runner.js";
import {
  ADJ_MODEL, BudgetExceededError, LABEL_MODEL, STATE_ADJ_SYSTEM, STATE_SYSTEM_A, STATE_SYSTEM_B,
  buildLabelSet, capturesFor, hostOf, labelCapture, loadHardNegatives, parseState, withBudget, type Capture,
} from "./labels.js";

type Call = { model: string; system: string; prompt: string };

function fakeRunner(answer: (c: Call) => unknown, usd = 0.01) {
  const calls: Call[] = [];
  const runner: LlmRunner = {
    async run(c) {
      calls.push(c);
      const out = answer(c);
      if (out instanceof Error) throw out;
      return { text: typeof out === "string" ? out : JSON.stringify(out), tokens: 50, notionalUsd: usd };
    },
  };
  return { runner, calls };
}

const capture = (html: string, extra: Partial<Capture> = {}): Capture => ({
  pageId: "p1", url: "https://www.example.test/a", finalUrl: "https://www.example.test/a", status: 200,
  headers: { "content-type": "text/html" }, html, view: "plain", ...extra,
});
const ARTICLE = `<html><head><title>Ferry timetable</title></head><body><article><p>${"The council approved the new ferry timetable on Tuesday. ".repeat(20)}</p></article></body></html>`;

describe("parseState", () => {
  it("reads the state from JSON, tolerating fences, prose and spelling variants", () => {
    expect(parseState('{"state":"blocked"}')).toBe("blocked");
    expect(parseState('```json\n{"state": "app shell"}\n```')).toBe("app_shell");
    expect(parseState('Sure: {"state":"App-Shell","why":"x"}')).toBe("app_shell");
    expect(parseState('{"state":"CONTENT"}')).toBe("content");
    expect(parseState('{"state":"maybe"}')).toBeNull();
    expect(parseState("nope")).toBeNull();
  });
});

describe("capturesFor", () => {
  it("yields the plain capture and, when present, the rendered one", () => {
    const raw = { id: "p1", url: "https://x.test/", finalUrl: "https://x.test/", status: 403, capturedAt: "", headers: { a: "b" }, html: "<p>plain</p>" };
    expect(capturesFor(raw).map((c) => c.view)).toEqual(["plain"]);
    const both = capturesFor({ ...raw, rendered: { finalUrl: "https://x.test/r", html: "<p>r</p>" } });
    expect(both.map((c) => [c.view, c.status, c.finalUrl])).toEqual([["plain", 403, "https://x.test/"], ["rendered", 403, "https://x.test/r"]]);
  });
  it("hostOf strips www", () => {
    expect(hostOf("https://www.example.test/a?b")).toBe("example.test");
  });
});

describe("labelCapture", () => {
  it("two Haiku labellers on different prompts; agreement needs no adjudicator", async () => {
    const { runner, calls } = fakeRunner(() => ({ state: "content" }));
    const r = await labelCapture({ capture: capture(ARTICLE), runner });
    expect(r).toMatchObject({ label: "content", agreement: "agreed", labeller: [`${LABEL_MODEL}:a`, `${LABEL_MODEL}:b`] });
    expect(calls.map((c) => c.model)).toEqual([LABEL_MODEL, LABEL_MODEL]);
    expect(new Set(calls.map((c) => c.system))).toEqual(new Set([STATE_SYSTEM_A, STATE_SYSTEM_B]));
    expect(LABEL_MODEL).toBe("haiku");
  });
  it("disagreement goes to Sonnet, never Opus", async () => {
    const { runner, calls } = fakeRunner((c) => (c.system === STATE_SYSTEM_A ? { state: "content" } : c.system === STATE_SYSTEM_B ? { state: "app_shell" } : { state: "app_shell" }));
    const r = await labelCapture({ capture: capture("<div id=root></div>"), runner });
    expect(r).toMatchObject({ label: "app_shell", agreement: "adjudicated", votes: { a: "content", b: "app_shell", adj: "app_shell" } });
    expect(calls.map((c) => c.model)).toEqual([LABEL_MODEL, LABEL_MODEL, ADJ_MODEL]);
    expect(calls[2]!.system).toBe(STATE_ADJ_SYSTEM);
    expect(ADJ_MODEL).toBe("sonnet");
    expect(calls.some((c) => /opus/i.test(c.model))).toBe(false);
  });
  it("unparseable adjudication leaves the capture unresolved", async () => {
    const { runner } = fakeRunner((c) => (c.system === STATE_SYSTEM_A ? { state: "content" } : c.system === STATE_SYSTEM_B ? { state: "blocked" } : "no idea"));
    const r = await labelCapture({ capture: capture(ARTICLE), runner });
    expect(r.label).toBeNull();
    expect(r.agreement).toBe("unresolved");
  });
  it("prompts carry status and page text but treat the page as data", async () => {
    const { runner, calls } = fakeRunner(() => ({ state: "blocked" }));
    await labelCapture({ capture: capture("<title>Just a moment...</title><p>Verify you are human</p>", { status: 403 }), runner });
    for (const c of calls) {
      expect(c.prompt).toContain("403");
      expect(c.prompt).toContain("Verify you are human");
    }
    expect(STATE_SYSTEM_A).toMatch(/DATA/);
  });
});

describe("withBudget", () => {
  it("stops before a call once the cap is spent", async () => {
    const { runner } = fakeRunner(() => ({ state: "content" }), 0.3);
    const b = withBudget(runner, 0.5);
    await b.run({ model: "haiku", system: "", prompt: "" });
    await b.run({ model: "haiku", system: "", prompt: "" });
    expect(b.spent()).toBeCloseTo(0.6);
    await expect(b.run({ model: "haiku", system: "", prompt: "" })).rejects.toBeInstanceOf(BudgetExceededError);
  });
});

describe("loadHardNegatives / buildLabelSet", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
  const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "ps-")); dirs.push(d); return d; };

  it("tags ab-bench browser pages and h2h confidently-wrong reads", () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, "read-pages.json"), JSON.stringify([{ pageId: "a", reason: "browser-class" }, { pageId: "b", reason: "h2h-browser-routed" }]));
    fs.writeFileSync(path.join(d, "router.jsonl"), [
      { kind: "read", taskId: "read.b", confidentWrong: true },
      { kind: "read", taskId: "read.c", confidentWrong: false },
      { kind: "action", taskId: "act.x", confidentWrong: true },
    ].map((r) => JSON.stringify(r)).join("\n"));
    const m = loadHardNegatives({ abReadPages: path.join(d, "read-pages.json"), h2hRouter: path.join(d, "router.jsonl") });
    expect(Object.fromEntries(m)).toEqual({ a: ["ab-browser-page"], b: ["ab-browser-page", "h2h-confident-wrong"] });
  });

  it("labels every capture, writes no HTML, records spend and agreement, and resumes from cache", async () => {
    const d = tmp();
    const corpus = path.join(d, "corpus");
    fs.mkdirSync(path.join(corpus, "raw"), { recursive: true });
    const raws = [
      { id: "p1", url: "https://a.test/1", finalUrl: "https://a.test/1", status: 200, capturedAt: "", headers: {}, html: ARTICLE },
      { id: "p2", url: "https://b.test/2", finalUrl: "https://b.test/2", status: 200, capturedAt: "", headers: {}, html: "<div id=root></div>", rendered: { finalUrl: "https://b.test/2", html: ARTICLE } },
    ];
    for (const r of raws) fs.writeFileSync(path.join(corpus, "raw", `${r.id}.json`), JSON.stringify(r));
    const gold = [{ pageId: "p1", url: "https://a.test/1", stratum: "article" }, { pageId: "p2", url: "https://b.test/2", stratum: "spa" }];
    fs.writeFileSync(path.join(d, "gold.json"), JSON.stringify(gold));
    const { runner, calls } = fakeRunner((c) => ({ state: c.prompt.includes("Ferry") || c.prompt.includes("ferry") ? "content" : "app_shell" }));
    const out = await buildLabelSet({ corpusDir: corpus, goldPath: path.join(d, "gold.json"), hardNegatives: new Map([["p2", ["ab-browser-page"]]]), runner, cacheDir: path.join(d, "cache"), maxUsd: 5 });
    expect(out.labels.map((l) => [l.pageId, l.view, l.label, l.agreement])).toEqual([
      ["p1", "plain", "content", "agreed"], ["p2", "plain", "app_shell", "agreed"], ["p2", "rendered", "content", "agreed"],
    ]);
    expect(out.labels[1]).toMatchObject({ url: "https://b.test/2", host: "b.test", stratum: "spa", hardNegative: ["ab-browser-page"] });
    expect(JSON.stringify(out)).not.toMatch(/<div|<html|ferry/i);
    expect(out.meta.counts).toMatchObject({ content: 2, app_shell: 1 });
    expect(out.meta.agreement).toMatchObject({ agreed: 3, adjudicated: 0, unresolved: 0 });
    expect(out.meta.spendUsd).toBeCloseTo(0.06);
    expect(out.meta.kappa).toBe(1);
    const n = calls.length;
    const again = await buildLabelSet({ corpusDir: corpus, goldPath: path.join(d, "gold.json"), hardNegatives: new Map(), runner, cacheDir: path.join(d, "cache"), maxUsd: 5 });
    expect(calls.length).toBe(n);
    expect(again.labels.map((l) => l.label)).toEqual(["content", "app_shell", "content"]);
  });

  it("refuses a holdout gold", async () => {
    const { runner } = fakeRunner(() => ({ state: "content" }));
    await expect(buildLabelSet({ corpusDir: "/nope", goldPath: "/x/holdout/gold.json", hardNegatives: new Map(), runner, cacheDir: "/nope", maxUsd: 1 })).rejects.toThrow(/holdout/);
  });
});

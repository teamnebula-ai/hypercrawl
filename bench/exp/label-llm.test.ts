import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyManifest, sha256, type CorpusEntry } from "../live/corpus.js";
import { articleHtml, snap, BLOCK_HTML, S1, S2, S3, S4, BOILER } from "./fixtures.test-util.js";
import { ADJ_SYSTEM, P1_SYSTEM, P2_SYSTEM, computeStats, labelPage, main, parseCliArgs, parseLabel, runLabelling, type PageResult } from "./label-llm.js";
import type { LlmRunner } from "./runner.js";

type Call = { model: string; system: string; prompt: string };
type Handler = (c: Call) => unknown;

function fakeRunner(handler: Handler) {
  const calls: Call[] = [];
  const runner: LlmRunner = {
    async run(c) {
      calls.push(c);
      const out = handler(c);
      if (out instanceof Error) throw out;
      return { text: typeof out === "string" ? out : JSON.stringify(out), tokens: 100, notionalUsd: c.model === "sonnet" ? 0.02 : 0.005 };
    },
  };
  return { runner, calls };
}

const good = {
  blocked: false, hasMainContent: true, key: [S1, S2, S3], boilerplate: BOILER,
  needle: "Ferry Timetable Approved", expectSuccess: true,
  fields: { title: "Ferry Timetable Approved", author: "Jo Marsh" },
};
const entry = (id: string, html: string): CorpusEntry => ({ id, url: `https://example.test/${id}`, category: "article", capturedAt: "2026-01-01T00:00:00Z", status: 200, finalUrl: `https://example.test/${id}`, contentHash: sha256(html), bytes: html.length });

const run = (raw = snap("p1", articleHtml()), h: Handler) => {
  const f = fakeRunner(h);
  return { ...f, result: labelPage({ entry: entry(raw.id, raw.html), raw, runner: f.runner, split: "holdout", stratum: "article" }) };
};

describe("parseLabel", () => {
  it("parses fenced JSON, coerces types and rejects non-objects", () => {
    const l = parseLabel("```json\n" + JSON.stringify({ ...good, key: [S1, 5, S2, S3, S4] }) + "\n```")!;
    expect(l.key).toEqual([S1, S2, S3, S4]);
    expect(l.fields.author).toBe("Jo Marsh");
    expect(parseLabel("nope")).toBeNull();
    expect(parseLabel('{"blocked":"maybe"}')).toBeNull();
  });
  it("finds JSON surrounded by prose", () => {
    expect(parseLabel("Sure! " + JSON.stringify(good) + " Hope that helps")!.needle).toBe("Ferry Timetable Approved");
  });
});

describe("labelPage", () => {
  it("both labellers agree: all tasks agreed, adjudicator never called, Haiku on both views", async () => {
    const { result, calls } = run(undefined, () => good);
    const r = await result;
    expect(calls.map((c) => c.model)).toEqual(["haiku", "haiku"]);
    expect(new Set(calls.map((c) => c.system))).toEqual(new Set([P1_SYSTEM, P2_SYSTEM]));
    expect(P1_SYSTEM).not.toBe(P2_SYSTEM);
    expect(calls.find((c) => c.system === P2_SYSTEM)!.prompt).toContain("[chrome]");
    expect(r.gold.status).toEqual({ block: "agreed", read: "agreed", data: "agreed", extract: "agreed" });
    expect(r.gold.block).toEqual({ blocked: false });
    expect(r.gold.read).toEqual({ key: [S1, S2, S3], boilerplate: BOILER });
    expect(r.gold.data).toEqual({ needle: "Ferry Timetable Approved", expectSuccess: true });
    expect(r.gold.extract).toEqual({ fields: { title: "Ferry Timetable Approved", author: "Jo Marsh" } });
    expect(r.gold.labelledHash).toBe(sha256(articleHtml()));
    expect(r.gold.labellers).toEqual(["haiku:view-a", "haiku:view-b"]);
    expect(r.gold).toMatchObject({ pageId: "p1", split: "holdout", stratum: "article" });
  });

  it("blocked page agreed: only the block task", async () => {
    const b = { ...good, blocked: true, hasMainContent: false, key: [], boilerplate: null, needle: null, expectSuccess: false, fields: {} };
    const { result } = run(snap("p2", BLOCK_HTML, { status: 403 }), () => b);
    const r = await result;
    expect(r.gold.status).toEqual({ block: "agreed" });
    expect(r.gold.block).toEqual({ blocked: true });
    expect(r.gold.read).toBeUndefined();
  });

  it("block disagreement goes to the Sonnet adjudicator with both views and both answers", async () => {
    const { result, calls } = run(undefined, (c) => {
      if (c.model === "sonnet") return good;
      return c.system === P1_SYSTEM ? good : { ...good, blocked: true };
    });
    const r = await result;
    const adj = calls.filter((c) => c.model === "sonnet");
    expect(adj).toHaveLength(1);
    expect(adj[0]!.system).toBe(ADJ_SYSTEM);
    expect(adj[0]!.prompt).toContain("VIEW A");
    expect(adj[0]!.prompt).toContain("VIEW B");
    expect(adj[0]!.prompt).toContain("ANSWER 1");
    expect(adj[0]!.prompt).toContain("ANSWER 2");
    expect(calls.some((c) => c.model === "opus")).toBe(false);
    expect(r.gold.status.block).toBe("adjudicated");
    expect(r.gold.block).toEqual({ blocked: false });
    expect(r.gold.status.read).toBe("agreed");
  });

  it("adjudicator answer that fails verification is excluded", async () => {
    const { result } = run(undefined, (c) => {
      if (c.model === "sonnet") return { ...good, blocked: true }; // page has plenty of content
      return c.system === P1_SYSTEM ? good : { ...good, blocked: true };
    });
    const r = await result;
    expect(r.gold.status.block).toMatch(/^excluded:/);
    expect(r.gold.status.read).toBeUndefined();
  });

  it("read: unverifiable key sentences are dropped, <2 left triggers adjudication", async () => {
    const weak = { ...good, key: [S1, "fabricated sentence not on the page whatsoever", "another fabricated sentence not present here"] };
    const { result, calls } = run(undefined, (c) => (c.model === "sonnet" ? good : weak));
    const r = await result;
    expect(calls.filter((c) => c.model === "sonnet")).toHaveLength(1);
    expect(r.gold.status.read).toBe("adjudicated");
    expect(r.gold.read!.key).toEqual([S1, S2, S3]);
  });

  it("read: prefers sentences both proposed, keeps at most 3", async () => {
    const a = { ...good, key: [S1, S2, S3] };
    const b = { ...good, key: [S4, S3, S2] };
    const { result } = run(undefined, (c) => (c.system === P1_SYSTEM ? a : b));
    const r = await result;
    expect(r.gold.status.read).toBe("agreed");
    expect(r.gold.read!.key).toHaveLength(3);
    expect(r.gold.read!.key.slice(0, 2).sort()).toEqual([S2, S3].sort());
  });

  it("data: agrees on expectSuccess, prefers labeller 1's needle", async () => {
    const a = { ...good, needle: "Ferry Timetable Approved" };
    const b = { ...good, needle: "Jo Marsh" };
    const { result } = run(undefined, (c) => (c.system === P1_SYSTEM ? a : b));
    expect((await result).gold.data!.needle).toBe("Ferry Timetable Approved");
  });

  it("data: expectSuccess disagreement is adjudicated", async () => {
    const { result } = run(undefined, (c) => (c.model === "sonnet" ? good : c.system === P1_SYSTEM ? good : { ...good, expectSuccess: false }));
    const r = await result;
    expect(r.gold.status.data).toBe("adjudicated");
    expect(r.gold.data!.expectSuccess).toBe(true);
  });

  it("extract: matches by normalised value, ignores field names; omitted when neither proposes fields", async () => {
    const a = { ...good, fields: { author: "Jo Marsh", date: "2026-03-04" } };
    const b = { ...good, fields: { writer: "jo  marsh", price: "5.00" } };
    const r = await run(undefined, (c) => (c.system === P1_SYSTEM ? a : b)).result;
    expect(r.gold.status.extract).toBe("agreed");
    expect(r.gold.extract!.fields).toEqual({ author: "Jo Marsh" });
    const none = await run(undefined, () => ({ ...good, fields: {} })).result;
    expect(none.gold.status.extract).toBeUndefined();
    expect(none.gold.extract).toBeUndefined();
  });

  it("invalid JSON is repaired by one retry; second failure marks the labeller failed", async () => {
    let n = 0;
    const r1 = await run(undefined, (c) => (c.system === P1_SYSTEM && n++ === 0 ? "I think it is fine." : good)).result;
    expect(r1.gold.status.block).toBe("agreed");
    expect(r1.usage.haiku!.calls).toBe(3);
    const r2 = await run(undefined, (c) => (c.system === P1_SYSTEM ? "garbage" : good)).result;
    expect(r2.gold.status.block).toBe("excluded:labeller-failed");
    expect(r2.failures).toBe(1);
  });

  it("runner errors exclude the page and count failures", async () => {
    const r = await run(undefined, () => new Error("down")).result;
    expect(r.gold.status.block).toBe("excluded:labeller-failed");
    expect(r.failures).toBeGreaterThan(0);
  });

  it("tracks tokens and notional USD per model", async () => {
    const r = await run(undefined, (c) => (c.model === "sonnet" ? good : c.system === P1_SYSTEM ? good : { ...good, expectSuccess: false })).result;
    expect(r.usage.haiku).toEqual({ calls: 2, tokens: 200, usd: 0.01 });
    expect(r.usage.sonnet).toEqual({ calls: 1, tokens: 100, usd: 0.02 });
  });
});

describe("computeStats", () => {
  it("counts per task status, kappa on raw votes, usage and failures", () => {
    const mk = (blockA: boolean, blockB: boolean, expA: boolean, expB: boolean, status: Record<string, string>): PageResult => ({
      gold: { pageId: "x", url: "u", split: "dev", stratum: "article", labelledHash: "h", status, labellers: [] },
      votes: { a: { blocked: blockA, expectSuccess: expA }, b: { blocked: blockB, expectSuccess: expB } },
      usage: { haiku: { calls: 2, tokens: 10, usd: 0.1 } }, failures: 0,
    });
    const s = computeStats([
      mk(false, false, true, true, { block: "agreed", read: "agreed" }),
      mk(true, true, false, false, { block: "agreed" }),
      mk(false, true, true, false, { block: "adjudicated", read: "excluded:x" }),
      mk(false, false, true, true, { block: "agreed", read: "agreed" }),
    ]);
    expect(s.tasks.block).toEqual({ agreed: 3, adjudicated: 1, excluded: 0 });
    expect(s.tasks.read).toEqual({ agreed: 2, adjudicated: 0, excluded: 1 });
    expect(s.kappa.block.n).toBe(4);
    expect(s.kappa.block.kappa).toBeCloseTo(0.5, 5);
    expect(s.usage.haiku).toEqual({ calls: 8, tokens: 40, usd: 0.4 });
    expect(s.pages).toBe(4);
  });
});

describe("runLabelling (resumable CLI core)", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
  function corpus() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "exp-label-"));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, "raw"));
    const m = emptyManifest();
    for (const id of ["a1", "a2", "a3"]) {
      const html = articleHtml(`<p>${id}</p>`);
      m.entries.push({ ...entry(id, html), id });
      fs.writeFileSync(path.join(dir, "raw", `${id}.json`), JSON.stringify(snap(id, html)));
    }
    m.entries.push({ ...entry("ghost", "x"), id: "ghost" }); // no raw snapshot
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(m));
    fs.writeFileSync(path.join(dir, "strata.json"), JSON.stringify({ "https://example.test/a2": "nonEnglish" }));
    return dir;
  }

  it("writes gold + stats, uses strata.json, skips missing raw, and resumes from the cache", async () => {
    const dir = corpus();
    const out = path.join(dir, "out", "gold.json");
    const f1 = fakeRunner(() => good);
    const s1 = await runLabelling({ corpus: dir, split: "holdout", out, runner: f1.runner, concurrency: 2 });
    expect(f1.calls).toHaveLength(6);
    const gold = JSON.parse(fs.readFileSync(out, "utf8"));
    expect(gold).toHaveLength(3);
    expect(gold.find((g: { pageId: string }) => g.pageId === "a2").stratum).toBe("nonEnglish");
    expect(gold.find((g: { pageId: string }) => g.pageId === "a1").stratum).toBe("article");
    const stats = JSON.parse(fs.readFileSync(out + ".stats.json", "utf8"));
    expect(stats.pages).toBe(3);
    expect(stats.missingRaw).toBe(1);
    expect(s1.pages).toBe(3);

    const f2 = fakeRunner(() => good);
    await runLabelling({ corpus: dir, split: "holdout", out, runner: f2.runner, concurrency: 2 });
    expect(f2.calls).toHaveLength(0);
    expect(JSON.parse(fs.readFileSync(out + ".stats.json", "utf8")).usage.haiku.calls).toBe(6);
  });

  it("honours --limit and retries failed pages on restart", async () => {
    const dir = corpus();
    const out = path.join(dir, "gold.json");
    const f1 = fakeRunner(() => new Error("down"));
    await runLabelling({ corpus: dir, split: "dev", out, runner: f1.runner, concurrency: 1, limit: 2 });
    expect(JSON.parse(fs.readFileSync(out, "utf8"))).toHaveLength(2);
    const f2 = fakeRunner(() => good);
    await runLabelling({ corpus: dir, split: "dev", out, runner: f2.runner, concurrency: 1 });
    expect(f2.calls.length).toBe(6);
    expect(JSON.parse(fs.readFileSync(out, "utf8")).every((g: { status: { block: string } }) => g.status.block === "agreed")).toBe(true);
  });

  it("--max-usd stops starting new pages once this run's spend reaches the cap; cached pages cost nothing", async () => {
    const dir = corpus();
    const out = path.join(dir, "gold.json");
    // Each page: two Haiku calls at 0.005 = 0.01.
    const f1 = fakeRunner(() => good);
    const s1 = await runLabelling({ corpus: dir, split: "holdout", out, runner: f1.runner, concurrency: 1, maxUsd: 0.015 });
    expect(f1.calls).toHaveLength(4);
    expect(s1.budget).toEqual({ maxUsd: 0.015, spentUsd: 0.02, stopped: true, unlabelled: 1 });
    expect(JSON.parse(fs.readFileSync(out, "utf8"))).toHaveLength(2);
    expect(JSON.parse(fs.readFileSync(out + ".stats.json", "utf8")).budget.stopped).toBe(true);

    const f2 = fakeRunner(() => good);
    const s2 = await runLabelling({ corpus: dir, split: "holdout", out, runner: f2.runner, concurrency: 1, maxUsd: 0.015 });
    expect(f2.calls).toHaveLength(2);
    expect(s2.budget).toEqual({ maxUsd: 0.015, spentUsd: 0.01, stopped: false, unlabelled: 0 });
    expect(JSON.parse(fs.readFileSync(out, "utf8"))).toHaveLength(3);
  });

  it("refuses a non-positive or non-numeric --max-usd", async () => {
    const dir = corpus();
    const f = fakeRunner(() => good);
    await expect(runLabelling({ corpus: dir, split: "dev", out: path.join(dir, "g.json"), runner: f.runner, maxUsd: 0 })).rejects.toThrow(/max-usd/);
    await expect(runLabelling({ corpus: dir, split: "dev", out: path.join(dir, "g.json"), runner: f.runner, maxUsd: Number.NaN })).rejects.toThrow(/max-usd/);
    expect(f.calls).toHaveLength(0);
  });
});

describe("label-llm CLI: spend cap required", () => {
  const base = ["--corpus", "/nonexistent-corpus", "--split", "dev", "--out", "/nonexistent-out/gold.json"];

  it("parseCliArgs refuses to run without a positive --max-usd", () => {
    expect(() => parseCliArgs(base)).toThrow(/--max-usd/);
    for (const bad of ["0", "-1", "abc", "", "Infinity"]) expect(() => parseCliArgs([...base, "--max-usd", bad])).toThrow(/--max-usd/);
    expect(() => parseCliArgs([...base, "--max-usd"])).toThrow(/--max-usd/);
    expect(parseCliArgs([...base, "--max-usd", "2.5"])).toMatchObject({ corpus: "/nonexistent-corpus", split: "dev", maxUsd: 2.5 });
  });

  it("main never builds the paid runner when --max-usd is missing", async () => {
    let built = 0;
    const createRunner = () => {
      built++;
      return fakeRunner(() => good).runner;
    };
    await expect(main(base, { createRunner })).rejects.toThrow(/--max-usd/);
    await expect(main([...base, "--max-usd", "0"], { createRunner })).rejects.toThrow(/--max-usd/);
    expect(built).toBe(0);
  });

  it("with a cap, main builds the runner and starts the run", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llcli-"));
    const f = fakeRunner(() => good);
    await expect(main(["--corpus", path.join(dir, "missing"), "--split", "dev", "--out", path.join(dir, "g.json"), "--max-usd", "1"], { createRunner: () => f.runner })).rejects.toThrow(/manifest/);
    expect(f.calls).toHaveLength(0);
  });
});

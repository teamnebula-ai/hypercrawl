import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Arm, ArmRunOpts } from "./arms.js";
import { ALL_ARMS, DEFAULT_ARMS, HostGate, armShas, loadGold, makeArms, parseArgs, resolveArmSetup, runRound, seededShuffle } from "./live-run.js";
import type { ArmName, ArmResult, ExpGold } from "./types.js";

function gold(id: string, url: string, needle?: string): ExpGold {
  return {
    pageId: id, url, split: "holdout", stratum: "article", labelledHash: "h",
    ...(needle ? { data: { needle, expectSuccess: true } } : {}),
    status: {}, labellers: [],
  };
}

function fakeArm(name: ArmName, log: Array<{ arm: ArmName; url: string; needle?: string; t0: number; t1: number }>, delayMs = 0, failOn?: string): Arm {
  return {
    name,
    async run(url: string, opts: ArmRunOpts = {}): Promise<ArmResult> {
      const t0 = Date.now();
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      log.push({ arm: name, url, ...(opts.needle ? { needle: opts.needle } : {}), t0, t1: Date.now() });
      return {
        arm: name, round: opts.round ?? 0, pageId: opts.pageId ?? "?", url, startedAt: new Date(t0).toISOString(),
        blocked: null, markdown: "md", data: null, fields: null, latencyMs: Date.now() - t0, browserSeconds: 0,
        bytesFetched: 2, path: ["fake"], ...(failOn && url.includes(failOn) ? { error: "boom" } : {}),
      };
    },
  };
}

const deps = (extra: Record<string, unknown> = {}) => ({
  describeEnv: async () => ({ chromium: "Chromium 1.2.3", node: "v22.0.0", shas: { "A-main": "aaa", "B-branch": "bbb" } }),
  now: () => Date.now(),
  ...extra,
});

function tmp() { return mkdtempSync(join(tmpdir(), "exp-live-")); }
function rows(out: string, round: number): ArmResult[] {
  return readFileSync(join(out, `round-${round}.jsonl`), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

describe("parseArgs", () => {
  it("requires gold, round and out; parses the optional ones", () => {
    expect(() => parseArgs(["--gold", "g.json"])).toThrow(/round/);
    const a = parseArgs(["--gold", "g.json", "--round", "2", "--out", "o", "--arms", "A-main,C-readability", "--concurrency", "3", "--limit", "5", "--deadline", "2030-01-01T00:00:00Z"]);
    expect(a).toMatchObject({ gold: "g.json", round: 2, out: "o", arms: ["A-main", "C-readability"], concurrency: 3, limit: 5 });
    expect(a.deadline?.toISOString()).toBe("2030-01-01T00:00:00.000Z");
  });
  it("defaults: all arms, concurrency 6, no limit, no deadline", () => {
    const a = parseArgs(["--gold", "g", "--round", "1", "--out", "o"]);
    expect(a.arms).toEqual(["A-main", "B-branch", "C-readability"]);
    expect(a.concurrency).toBe(6);
    expect(a.limit).toBeUndefined();
    expect(a.deadline).toBeUndefined();
  });
  it("rejects an unknown arm and a bad deadline", () => {
    expect(() => parseArgs(["--gold", "g", "--round", "1", "--out", "o", "--arms", "Z"])).toThrow(/arm/i);
    expect(() => parseArgs(["--gold", "g", "--round", "1", "--out", "o", "--deadline", "soon"])).toThrow(/deadline/i);
  });
});

describe("seededShuffle", () => {
  it("is a deterministic permutation of the input", () => {
    const xs = ["a", "b", "c", "d", "e", "f"];
    const s1 = seededShuffle(xs, 1042);
    expect(seededShuffle(xs, 1042)).toEqual(s1);
    expect([...s1].sort()).toEqual(xs);
    expect(xs).toEqual(["a", "b", "c", "d", "e", "f"]); // input untouched
  });
  it("different seeds give different orders somewhere", () => {
    const xs = ["a", "b", "c"];
    const seen = new Set<string>();
    for (let s = 0; s < 40; s++) seen.add(seededShuffle(xs, s).join(""));
    expect(seen.size).toBeGreaterThan(3);
  });
});

describe("HostGate", () => {
  it("keeps >= gap between the end of one request and the start of the next to the same host", async () => {
    let clock = 0;
    const waits: number[] = [];
    const gate = new HostGate(1500, { now: () => clock, sleep: async (ms) => { waits.push(ms); clock += ms; } });
    await gate.run("h", async () => { clock += 200; }); // first request: no wait
    await gate.run("h", async () => { clock += 100; }); // 0 ms since the end: waits 1500
    clock += 400; // 400 ms pass
    await gate.run("h", async () => {}); // waits 1100
    expect(waits).toEqual([1500, 1100]);
  });
  it("does not delay a different host and serialises the same host", async () => {
    const gate = new HostGate(0, { now: () => Date.now(), sleep: async () => {} });
    const order: string[] = [];
    const slow = gate.run("a", async () => { order.push("a1-start"); await new Promise((r) => setTimeout(r, 30)); order.push("a1-end"); });
    const same = gate.run("a", async () => { order.push("a2"); });
    const other = gate.run("b", async () => { order.push("b"); });
    await Promise.all([slow, same, other]);
    expect(order.indexOf("b")).toBeLessThan(order.indexOf("a1-end"));
    expect(order.indexOf("a2")).toBeGreaterThan(order.indexOf("a1-end"));
  });
});

describe("loadGold", () => {
  it("reads a JSON array, a {pages} wrapper or JSONL", () => {
    const d = tmp();
    const g = [gold("p1", "https://a.example/")];
    writeFileSync(join(d, "a.json"), JSON.stringify(g));
    writeFileSync(join(d, "b.json"), JSON.stringify({ pages: g }));
    writeFileSync(join(d, "c.jsonl"), g.map((x) => JSON.stringify(x)).join("\n") + "\n");
    for (const f of ["a.json", "b.json", "c.jsonl"]) expect(loadGold(join(d, f)).map((x) => x.pageId)).toEqual(["p1"]);
  });
});

describe("runRound", () => {
  const pages = [
    gold("p1", "https://one.example/a", "NEEDLE1"),
    gold("p2", "https://two.example/b"),
    gold("p3", "https://three.example/c"),
  ];

  it("runs every arm on every page, passes the gold needle, appends JSONL, writes meta", async () => {
    const out = tmp();
    const log: Array<{ arm: ArmName; url: string; needle?: string; t0: number; t1: number }> = [];
    const arms = (["A-main", "B-branch", "C-readability"] as const).map((n) => fakeArm(n, log));
    const res = await runRound({ pages, arms, round: 1, out, concurrency: 2, gapMs: 0 }, deps());
    expect(res.cutShort).toBe(false);
    const r = rows(out, 1);
    expect(r).toHaveLength(9);
    expect(log.filter((l) => l.url.endsWith("/a")).every((l) => l.needle === "NEEDLE1")).toBe(true);
    expect(log.filter((l) => !l.url.endsWith("/a")).every((l) => l.needle === undefined)).toBe(true);
    expect(new Set(r.map((x) => x.round))).toEqual(new Set([1]));
    const meta = JSON.parse(readFileSync(join(out, "round-1.meta.json"), "utf8"));
    expect(meta).toMatchObject({
      round: 1, cutShort: false, chromium: "Chromium 1.2.3", node: "v22.0.0",
      shas: { "A-main": "aaa", "B-branch": "bbb" },
      counts: { pages: 3, rowsWritten: 9, rowsSkipped: 0, errors: 0 },
    });
    expect(typeof meta.startedAt).toBe("string");
    expect(typeof meta.endedAt).toBe("string");
  });

  it("orders the arms per page by seed = round*1000 + pageIndex", async () => {
    const out = tmp();
    const log: Array<{ arm: ArmName; url: string; t0: number; t1: number }> = [];
    const arms = (["A-main", "B-branch", "C-readability"] as const).map((n) => fakeArm(n, log));
    await runRound({ pages, arms, round: 2, out, concurrency: 1, gapMs: 0 }, deps());
    for (let i = 0; i < pages.length; i++) {
      const got = log.filter((l) => l.url === pages[i]!.url).map((l) => l.arm);
      expect(got).toEqual(seededShuffle(["A-main", "B-branch", "C-readability"] as ArmName[], 2 * 1000 + i));
    }
  });

  it("is resumable: existing pageId+arm rows are not re-run or duplicated", async () => {
    const out = tmp();
    const log: Array<{ arm: ArmName; url: string; t0: number; t1: number }> = [];
    const arms = (["A-main", "C-readability"] as const).map((n) => fakeArm(n, log));
    await runRound({ pages: pages.slice(0, 2), arms, round: 1, out, concurrency: 2, gapMs: 0 }, deps());
    const firstCalls = log.length;
    expect(firstCalls).toBe(4);
    await runRound({ pages, arms, round: 1, out, concurrency: 2, gapMs: 0 }, deps());
    expect(log.length - firstCalls).toBe(2); // only page 3, both arms
    const r = rows(out, 1);
    expect(r).toHaveLength(6);
    expect(new Set(r.map((x) => `${x.pageId}|${x.arm}`)).size).toBe(6);
    const meta = JSON.parse(readFileSync(join(out, "round-1.meta.json"), "utf8"));
    expect(meta.counts).toMatchObject({ rowsWritten: 2, rowsSkipped: 4 });
    expect(meta.resumed).toBe(true);
  });

  it("spaces consecutive requests to the same host and runs different hosts in parallel", async () => {
    const out = tmp();
    const log: Array<{ arm: ArmName; url: string; t0: number; t1: number }> = [];
    const arms = (["A-main", "B-branch"] as const).map((n) => fakeArm(n, log, 10));
    const same = [gold("s1", "https://same.example/1"), gold("s2", "https://same.example/2"), gold("o1", "https://other.example/1")];
    const t = Date.now();
    await runRound({ pages: same, arms, round: 1, out, concurrency: 3, gapMs: 120 }, deps());
    const onSame = log.filter((l) => l.url.includes("same.example")).sort((a, b) => a.t0 - b.t0);
    expect(onSame).toHaveLength(4);
    for (let i = 1; i < onSame.length; i++) expect(onSame[i]!.t0 - onSame[i - 1]!.t1).toBeGreaterThanOrEqual(115);
    // the other host did not wait behind the same-host chain
    const other = log.filter((l) => l.url.includes("other.example")).sort((a, b) => a.t0 - b.t0);
    expect(other[0]!.t0 - t).toBeLessThan(100);
  });

  it("a row with an error is counted and listed in the meta; a throwing arm becomes an error row", async () => {
    const out = tmp();
    const log: Array<{ arm: ArmName; url: string; t0: number; t1: number }> = [];
    const thrower: Arm = { name: "B-branch", run: async () => { throw new Error("kaput"); } };
    const arms = [fakeArm("A-main", log, 0, "two.example"), thrower];
    await runRound({ pages, arms, round: 1, out, concurrency: 2, gapMs: 0 }, deps());
    const r = rows(out, 1);
    expect(r).toHaveLength(6);
    expect(r.filter((x) => x.arm === "B-branch").every((x) => x.error?.includes("kaput"))).toBe(true);
    const meta = JSON.parse(readFileSync(join(out, "round-1.meta.json"), "utf8"));
    expect(meta.counts.errors).toBe(4); // 3 thrown + 1 reported by A on two.example
    expect(meta.errors.length).toBeGreaterThan(0);
    expect(meta.errors[0]).toMatchObject({ pageId: expect.any(String), arm: expect.any(String), error: expect.any(String) });
  });

  it("stops launching pages after the deadline and records that the round was cut short", async () => {
    const out = tmp();
    const log: Array<{ arm: ArmName; url: string; t0: number; t1: number }> = [];
    const arms = [fakeArm("A-main", log, 40)];
    const many = Array.from({ length: 8 }, (_, i) => gold(`p${i}`, `https://h${i}.example/`));
    const deadline = new Date(Date.now() + 60);
    const res = await runRound({ pages: many, arms, round: 1, out, concurrency: 1, gapMs: 0, deadline }, deps());
    expect(res.cutShort).toBe(true);
    const n = rows(out, 1).length;
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(8);
    const meta = JSON.parse(readFileSync(join(out, "round-1.meta.json"), "utf8"));
    expect(meta.cutShort).toBe(true);
    expect(meta.deadline).toBe(deadline.toISOString());
    expect(meta.counts.pagesNotLaunched).toBe(8 - n);
  });

  it("--limit takes the first n pages", async () => {
    const out = tmp();
    const log: Array<{ arm: ArmName; url: string; t0: number; t1: number }> = [];
    await runRound({ pages, arms: [fakeArm("C-readability", log)], round: 1, out, concurrency: 1, gapMs: 0, limit: 2 }, deps());
    expect(rows(out, 1).map((r) => r.pageId)).toEqual(["p1", "p2"]);
    expect(existsSync(join(out, "round-1.meta.json"))).toBe(true);
  });
});

describe("D-variant: a fourth HyperCrawl arm with its own checkout and DB", () => {
  const base = ["--gold", "g", "--round", "1", "--out", "o"];

  it("parses --arm-d-root and --db-d and accepts D-variant in --arms; the default list leaves D out", () => {
    const a = parseArgs([...base, "--arms", "A-main,D-variant", "--arm-d-root", "/ck/d", "--db-d", "postgres://x/arm_d"]);
    expect(a.arms).toEqual(["A-main", "D-variant"]);
    expect(a.armDRoot).toBe("/ck/d");
    expect(a.dbD).toBe("postgres://x/arm_d");
    expect(ALL_ARMS).toContain("D-variant");
    expect(DEFAULT_ARMS).toEqual(["A-main", "B-branch", "C-readability"]);
    expect(parseArgs(base).arms).not.toContain("D-variant");
  });

  it("resolveArmSetup: flags beat env beat defaults for A/B; D takes flags only and needs a checkout when selected", () => {
    const opts = { env: {}, bRoot: "/ck/b", home: "/fakehome" };
    const def = resolveArmSetup(parseArgs(base), opts);
    expect(def["A-main"]).toEqual({ root: "/fakehome/Stash/hypercrawl-exp/arm-a-main", db: "postgres://hc@127.0.0.1:54329/arm_a" });
    expect(def["B-branch"]).toEqual({ root: "/ck/b", db: "postgres://hc@127.0.0.1:54329/arm_b" });
    expect(def["D-variant"]).toBeUndefined();
    const envAB = resolveArmSetup(parseArgs(base), { ...opts, env: { EXP_ARM_A_ROOT: "/env/a", EXP_DB_B: "postgres://env/b" } });
    expect(envAB["A-main"].root).toBe("/env/a");
    expect(envAB["B-branch"].db).toBe("postgres://env/b");

    expect(() => resolveArmSetup(parseArgs([...base, "--arms", "D-variant"]), opts)).toThrow(/--arm-d-root/);
    const flags = resolveArmSetup(parseArgs([...base, "--arms", "B-branch,D-variant", "--arm-d-root", "/ck/d"]), opts);
    expect(flags["D-variant"]).toEqual({ root: "/ck/d", db: "postgres://hc@127.0.0.1:54329/arm_d" });
    const db = resolveArmSetup(parseArgs([...base, "--arms", "D-variant", "--arm-d-root", "/ck/d", "--db-d", "postgres://x/d"]), opts);
    expect(db["D-variant"]).toEqual({ root: "/ck/d", db: "postgres://x/d" });
  });

  it("makeArms builds D exactly like A, through the HyperCrawl factory with its own root and DB", () => {
    const calls: Array<[string, string, string]> = [];
    const setup = resolveArmSetup(parseArgs([...base, "--arms", "A-main,B-branch,C-readability,D-variant", "--arm-a-root", "/ck/a", "--arm-d-root", "/ck/d", "--db-d", "pg://d"]), { env: {}, bRoot: "/ck/b", home: "/fakehome" });
    const arms = makeArms(["A-main", "B-branch", "C-readability", "D-variant"], setup, {
      hyperCrawl: (name, root, db) => { calls.push([name, root, db]); return { name, run: async () => { throw new Error("unused"); } }; },
      readability: () => ({ name: "C-readability", run: async () => { throw new Error("unused"); } }),
    });
    expect(arms.map((a) => a.name)).toEqual(["A-main", "B-branch", "C-readability", "D-variant"]);
    expect(calls).toEqual([
      ["A-main", "/ck/a", "postgres://hc@127.0.0.1:54329/arm_a"],
      ["B-branch", "/ck/b", "postgres://hc@127.0.0.1:54329/arm_b"],
      ["D-variant", "/ck/d", "pg://d"],
    ]);
  });

  it("armShas records A and B as before and adds D only when D runs", () => {
    const sha = (root: string) => `sha:${root}`;
    const opts = { env: {}, bRoot: "/ck/b", home: "/fakehome" };
    const def = parseArgs([...base, "--arm-a-root", "/ck/a"]);
    expect(armShas(def.arms, resolveArmSetup(def, opts), sha)).toEqual({ "A-main": "sha:/ck/a", "B-branch": "sha:/ck/b" });
    const withD = parseArgs([...base, "--arms", "B-branch,D-variant", "--arm-a-root", "/ck/a", "--arm-d-root", "/ck/d"]);
    expect(armShas(withD.arms, resolveArmSetup(withD, opts), sha)).toEqual({ "A-main": "sha:/ck/a", "B-branch": "sha:/ck/b", "D-variant": "sha:/ck/d" });
  });

  it("runRound runs a D arm alongside the others and the meta records its sha", async () => {
    const out = tmp();
    const log: Array<{ arm: ArmName; url: string; t0: number; t1: number }> = [];
    const arms = (["A-main", "B-branch", "D-variant"] as const).map((n) => fakeArm(n, log));
    const d = deps({ describeEnv: async () => ({ chromium: "c", node: "n", shas: { "A-main": "aaa", "B-branch": "bbb", "D-variant": "ddd" } }) });
    await runRound({ pages: [gold("p1", "https://one.example/a")], arms, round: 3, out, concurrency: 1, gapMs: 0 }, d);
    expect(rows(out, 3).map((r) => r.arm).sort()).toEqual(["A-main", "B-branch", "D-variant"]);
    const meta = JSON.parse(readFileSync(join(out, "round-3.meta.json"), "utf8"));
    expect(meta.arms).toEqual(expect.arrayContaining(["D-variant"]));
    expect(meta.shas["D-variant"]).toBe("ddd");
  });
});

import { describe, expect, it } from "vitest";
import type { McpSession } from "./arms.js";
import {
  buildSites,
  median,
  parseArgs,
  parseVisitOutcome,
  revisitEnv,
  renderReport,
  runSite,
  scoreVisit,
  summarize,
  type RevisitPage,
  type RevisitSite,
  type VisitRecord,
} from "./revisit.js";
import type { ExpGold } from "./types.js";

function gold(id: string, url: string, needle?: string, over: Partial<ExpGold> = {}): ExpGold {
  return {
    pageId: id, url, split: "dev", stratum: "job", labelledHash: "h",
    ...(needle ? { data: { needle, expectSuccess: true } } : {}),
    status: needle ? { data: "agreed" } : {}, labellers: ["x"], ...over,
  };
}

const outcome = (o: Record<string, unknown>) => JSON.stringify({ tier: 1, costUsd: 0, slotSeconds: 0, blocked: false, attempts: [], ...o });

describe("buildSites", () => {
  const g = [
    gold("a1", "https://jobs.example.test/acme/jobs/111", "Alpha"),
    gold("a2", "https://jobs.example.test/acme/jobs/222", "Beta"),
    gold("a3", "https://jobs.example.test/acme/jobs/333", "Gamma"),
    gold("b1", "https://shop.example.test/products/red-shirt", "Red"),
    gold("b2", "https://shop.example.test/products/blue-shirt", "Blue"),
    gold("c1", "https://www.news.example.test/2026/01/story-one", "One"),
  ];
  it("groups by host + path template and needs at least minPages", () => {
    const sites = buildSites(g, {}, { minPages: 3, maxPages: 5 });
    expect(sites).toHaveLength(1);
    expect(sites[0]!.host).toBe("jobs.example.test");
    expect(sites[0]!.pages.map((p) => p.pageId)).toEqual(["a1", "a2", "a3"]);
    expect(sites[0]!.pages.every((p) => p.origin === "gold")).toBe(true);
    expect(sites[0]!.pages[0]!.needle).toBe("Alpha");
  });
  it("tops a 2-page group up with same-pattern siblings, gold first, capped at maxPages", () => {
    const siblings = { "shop.example.test /products/:slug": ["https://shop.example.test/products/green-shirt", "https://shop.example.test/products/red-shirt", "https://shop.example.test/products/pink-shirt", "https://shop.example.test/products/teal-shirt"] };
    const sites = buildSites(g, siblings, { minPages: 3, maxPages: 4 });
    const shop = sites.find((s) => s.host === "shop.example.test")!;
    expect(shop.pages.map((p) => p.origin)).toEqual(["gold", "gold", "sibling", "sibling"]);
    // the duplicate of a gold URL is dropped, order is kept
    expect(shop.pages.map((p) => p.url)).toEqual([
      "https://shop.example.test/products/red-shirt", "https://shop.example.test/products/blue-shirt",
      "https://shop.example.test/products/green-shirt", "https://shop.example.test/products/pink-shirt",
    ]);
    expect(shop.pages[2]!.needle).toBeUndefined();
    expect(shop.pages[2]!.gold).toBeUndefined();
  });
  it("treats www. as the same host and caps sites", () => {
    const many = Array.from({ length: 30 }, (_, i) => Array.from({ length: 3 }, (_, j) => gold(`s${i}p${j}`, `https://site${i}.example.test/items/${j + 100}`, "n"))).flat();
    expect(buildSites(many, {}, { minPages: 3, maxPages: 5, maxSites: 25 })).toHaveLength(25);
    const w = [gold("w1", "https://www.x.example.test/p/1", "a"), gold("w2", "https://x.example.test/p/2", "b"), gold("w3", "https://x.example.test/p/3", "c")];
    expect(buildSites(w, {}, { minPages: 3, maxPages: 5 })).toHaveLength(1);
  });
});

describe("parseVisitOutcome", () => {
  it("an API replay win is a reuse of the learned api artifact", () => {
    const v = parseVisitOutcome({ isError: false, text: outcome({
      via: "api-replay", data: { title: "x" },
      attempts: [{ tier: 1, via: "api-replay", ok: true, costUsd: 0, slotSeconds: 0, artifact: { kind: "api", ok: true } }],
    }) });
    expect(v).toMatchObject({ via: "api-replay", tier: 1, claimedSuccess: true, dataNonEmpty: true, reused: "api" });
    expect(v.error).toBeUndefined();
    expect(v.path).toEqual(["t1:api-replay:ok"]);
  });
  it("a hydration win that taught a replay reports what was learned and no reuse", () => {
    const v = parseVisitOutcome({ isError: false, text: outcome({ via: "hydration", data: [{ a: 1 }], learned: { api: true, extractor: false }, attempts: [{ tier: 1, via: "hydration", ok: true }] }) });
    expect(v).toMatchObject({ reused: null, learned: { api: true, extractor: false } });
  });
  it("a learned extractor win reports reuse of the extractor", () => {
    const v = parseVisitOutcome({ isError: false, text: outcome({ via: "extract", data: { f: "v" }, attempts: [{ tier: 2, via: "extract", ok: true, artifact: { kind: "extractor", ok: true } }] }) });
    expect(v.reused).toBe("extractor");
  });
  it("a read-recipe win (route=recipe) reports reuse of the recipe; a failed recipe is a stale artifact", () => {
    const v = parseVisitOutcome({ isError: false, text: outcome({
      via: "hydration", route: "recipe", data: [{ a: 1 }],
      attempts: [{ tier: 0, via: "hydration", ok: true, artifact: { kind: "recipe", ok: true } }],
    }) });
    expect(v.reused).toBe("recipe");
    const s = parseVisitOutcome({ isError: false, text: outcome({
      via: "hydration", data: [{ a: 1 }],
      attempts: [{ tier: 0, via: "hydration", ok: false, reason: "recipe_shape_changed", artifact: { kind: "recipe", ok: false } }, { tier: 1, via: "hydration", ok: true }],
    }) });
    expect(s.reused).toBeNull();
    expect(s.staleArtifact).toBe("recipe");
  });
  it("blocked, empty and error outcomes are not successes", () => {
    expect(parseVisitOutcome({ isError: false, text: outcome({ blocked: true, via: "markdown", reason: "no_rung_satisfied_intent" }) })).toMatchObject({ claimedSuccess: false, dataNonEmpty: false });
    expect(parseVisitOutcome({ isError: false, text: outcome({ via: "hydration", data: {} }) })).toMatchObject({ claimedSuccess: false, dataNonEmpty: false });
    const e = parseVisitOutcome({ isError: true, text: "boom" });
    expect(e.error).toContain("boom");
    expect(e.claimedSuccess).toBe(false);
  });
  it("a stale artifact that was tried and failed is reported, not counted as reuse", () => {
    const v = parseVisitOutcome({ isError: false, text: outcome({ via: "hydration", data: { a: 1 }, attempts: [{ tier: 1, via: "hydration", ok: true, artifact: { kind: "api", ok: false } }] }) });
    expect(v.reused).toBeNull();
    expect(v.staleArtifact).toBe("api");
  });
});

describe("scoreVisit", () => {
  const parsed = (data: unknown, extra: Record<string, unknown> = {}) => parseVisitOutcome({ isError: false, text: outcome({ via: "api-replay", data, ...extra }) });
  it("gold page: the data task of score.ts decides", () => {
    const page: RevisitPage = { url: "u", pageId: "a1", origin: "gold", needle: "Alpha Role", gold: gold("a1", "u", "Alpha Role") };
    expect(scoreVisit(page, parsed({ title: "Alpha Role" }))).toEqual({ correct: true, weakOk: null, signal: "gold" });
    expect(scoreVisit(page, parsed({ title: "Other" }))).toEqual({ correct: false, weakOk: null, signal: "gold" });
  });
  it("sibling page: weak signal = non-empty data from a successful call", () => {
    const page: RevisitPage = { url: "u", pageId: "s1", origin: "sibling" };
    expect(scoreVisit(page, parsed({ title: "x" }))).toEqual({ correct: null, weakOk: true, signal: "weak" });
    expect(scoreVisit(page, parsed({}))).toEqual({ correct: null, weakOk: false, signal: "weak" });
  });
  it("a gold page without a scored data task falls back to the weak signal", () => {
    const page: RevisitPage = { url: "u", pageId: "g", origin: "gold", gold: gold("g", "u") };
    expect(scoreVisit(page, parsed({ a: 1 })).signal).toBe("weak");
  });
});

function fakeSession(log: string[], id: number, replies: (url: string, n: number) => { isError?: boolean; text: string }, bs = { v: 0 }): McpSession {
  let n = 0;
  return {
    async call(tool, args) {
      log.push(`s${id}:${tool}:${String(args.url)}:${String(args.needle ?? "")}`);
      bs.v += 0.5;
      const r = replies(String(args.url), n++);
      return { isError: r.isError ?? false, text: r.text };
    },
    browserSeconds: () => bs.v,
    async close() { log.push(`s${id}:close`); },
  };
}

const site: RevisitSite = {
  id: "jobs.example.test /acme/jobs/:id", host: "jobs.example.test", template: "/acme/jobs/:id",
  pages: [
    { url: "https://jobs.example.test/acme/jobs/1", pageId: "a1", origin: "gold", needle: "Alpha", gold: gold("a1", "https://jobs.example.test/acme/jobs/1", "Alpha") },
    { url: "https://jobs.example.test/acme/jobs/2", pageId: "a2", origin: "gold", needle: "Beta", gold: gold("a2", "https://jobs.example.test/acme/jobs/2", "Beta") },
    { url: "https://jobs.example.test/acme/jobs/3", pageId: "a3", origin: "sibling" },
  ],
};

describe("runSite", () => {
  const replies = (_u: string, n: number) =>
    n === 0
      ? { text: outcome({ via: "hydration", data: { t: "Alpha" }, learned: { api: true, extractor: false }, attempts: [{ tier: 1, via: "hydration", ok: true }] }) }
      : { text: outcome({ via: "api-replay", data: { t: n === 1 ? "Beta" : "z" }, attempts: [{ tier: 1, via: "api-replay", ok: true, artifact: { kind: "api", ok: true } }] }) };

  it("warm: one session for every visit, learned state reset once before, per-visit browser-seconds are deltas", async () => {
    const log: string[] = [];
    let opened = 0;
    const bs = { v: 0 };
    const recs = await runSite(site, "warm", {
      openSession: async () => fakeSession(log, ++opened, replies, bs),
      resetState: async () => { log.push("reset"); },
      sleep: async () => {}, now: () => 1000, gapMs: 0, timeoutMs: 1000,
    });
    expect(opened).toBe(1);
    expect(log.filter((l) => l === "reset")).toHaveLength(1);
    expect(log[0]).toBe("reset");
    expect(log[log.length - 1]).toBe("s1:close");
    expect(recs.map((r) => r.visit)).toEqual([1, 2, 3]);
    expect(recs.map((r) => r.reused)).toEqual([null, "api", "api"]);
    expect(recs.map((r) => r.browserSeconds)).toEqual([0.5, 0.5, 0.5]);
    expect(recs.map((r) => r.signal)).toEqual(["gold", "gold", "weak"]);
    expect(recs.map((r) => r.correct)).toEqual([true, true, null]);
    expect(recs[0]).toMatchObject({ mode: "warm", site: site.id, llmCalls: 0, llmTokens: 0, learnedApi: true });
    expect(recs[1]!.bytes).toBeGreaterThan(0);
    expect(log.filter((l) => l.includes(":hypercrawl_acquire:")).map((l) => l.split(":").slice(-1)[0])).toEqual(["Alpha", "Beta", ""]);
  });

  it("cold: a fresh session and a reset for every visit, so nothing is reused", async () => {
    const log: string[] = [];
    let opened = 0;
    const recs = await runSite(site, "cold", {
      openSession: async () => fakeSession(log, ++opened, () => ({ text: outcome({ via: "hydration", data: { t: "Alpha" }, attempts: [{ tier: 1, via: "hydration", ok: true }] }) })),
      resetState: async () => { log.push("reset"); },
      sleep: async () => {}, now: () => 1000, gapMs: 0, timeoutMs: 1000,
    });
    expect(opened).toBe(3);
    expect(log.filter((l) => l === "reset")).toHaveLength(3);
    expect(recs.every((r) => r.mode === "cold" && r.reused === null)).toBe(true);
  });

  it("a thrown call is recorded as an error row and the next visit still runs; sessions are closed", async () => {
    const log: string[] = [];
    const recs = await runSite(site, "warm", {
      openSession: async () => ({
        async call(_t, a) { if (String(a.url).endsWith("/2")) throw new Error("timeout after 5ms"); return { isError: false, text: outcome({ via: "hydration", data: { a: 1 } }) }; },
        browserSeconds: () => 0, async close() { log.push("close"); },
      }),
      resetState: async () => {}, sleep: async () => {}, now: () => 0, gapMs: 0, timeoutMs: 5,
    });
    expect(recs).toHaveLength(3);
    expect(recs[1]!.error).toContain("timeout");
    expect(recs[1]!.correct).toBe(false);
    expect(recs[2]!.error).toBeUndefined();
    expect(log).toEqual(["close"]);
  });

  it("sleeps gapMs between visits (not before the first)", async () => {
    const slept: number[] = [];
    await runSite(site, "warm", {
      openSession: async () => fakeSession([], 1, replies), resetState: async () => {},
      sleep: async (ms) => { slept.push(ms); }, now: () => 0, gapMs: 1500, timeoutMs: 1000,
    });
    expect(slept).toEqual([1500, 1500]);
  });
});

describe("median / summarize / renderReport", () => {
  const rec = (o: Partial<VisitRecord>): VisitRecord => ({
    site: "s1", host: "h", mode: "warm", visit: 1, url: "u", pageId: "p", origin: "gold", latencyMs: 1000, browserSeconds: 1, bytes: 100,
    llmCalls: 0, llmTokens: 0, path: [], via: "hydration", tier: 1, claimedSuccess: true, dataNonEmpty: true, reused: null,
    staleArtifact: null, learnedApi: false, learnedExtractor: false, signal: "gold", correct: true, weakOk: null, ...o,
  });
  it("median", () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
  });
  const rows: VisitRecord[] = [
    rec({ visit: 1, latencyMs: 4000, browserSeconds: 3, learnedApi: true }),
    rec({ visit: 2, latencyMs: 600, browserSeconds: 0, via: "api-replay", reused: "api" }),
    rec({ visit: 3, latencyMs: 800, browserSeconds: 0, via: "api-replay", reused: "api", signal: "weak", correct: null, weakOk: true }),
    rec({ visit: 1, mode: "cold", latencyMs: 4000, browserSeconds: 3 }),
    rec({ visit: 2, mode: "cold", latencyMs: 3000, browserSeconds: 2, correct: false }),
    rec({ visit: 3, mode: "cold", latencyMs: 5000, browserSeconds: 4, signal: "weak", correct: null, weakOk: false }),
    rec({ site: "s2", visit: 1, latencyMs: 2000, browserSeconds: 2 }),
    rec({ site: "s2", visit: 2, latencyMs: 2200, browserSeconds: 2 }),
  ];
  it("per site: visit 1 vs visits 2..n medians, reuse rate and correctness, plus the cold control", () => {
    const s = summarize(rows);
    const s1 = s.sites.find((x) => x.site === "s1")!;
    expect(s1.warm.first).toMatchObject({ n: 1, latencyMs: 4000, browserSeconds: 3 });
    expect(s1.warm.later).toMatchObject({ n: 2, latencyMs: 700, browserSeconds: 0, reuseRate: 1, goldCorrect: { ok: 1, of: 1 }, weakOk: { ok: 1, of: 1 } });
    expect(s1.cold).toMatchObject({ n: 3, latencyMs: 4000, browserSeconds: 3 });
    expect(s1.cold!.goldCorrect).toEqual({ ok: 1, of: 2 });
    const s2 = s.sites.find((x) => x.site === "s2")!;
    expect(s2.warm.later.reuseRate).toBe(0);
    expect(s2.cold).toBeNull();
  });
  it("overall pools visits across sites", () => {
    const s = summarize(rows);
    expect(s.overall.warm.first.n).toBe(2);
    expect(s.overall.warm.later.n).toBe(3);
    expect(s.overall.warm.later.reuseRate).toBeCloseTo(2 / 3);
    expect(s.overall.sitesWithReuse).toBe(1);
    expect(s.overall.sites).toBe(2);
  });
  it("the report is markdown with a per-site table, an overall row and the not-measured statement", () => {
    const md = renderReport(summarize(rows), { date: "2026-12-13" });
    expect(md).toContain("| site |");
    expect(md).toContain("s1");
    expect(md).toContain("Overall");
    expect(md).toMatch(/not measured/i);
    expect(md).toContain("ANTHROPIC_API_KEY");
  });
});

describe("parseArgs", () => {
  it("run needs a plan and an out dir", () => {
    expect(() => parseArgs(["run"])).toThrow(/--plan/);
    const a = parseArgs(["run", "--plan", "p.json", "--out", "o", "--db", "postgres://x/revisit"]);
    expect(a).toMatchObject({ cmd: "run", plan: "p.json", out: "o", db: "postgres://x/revisit", gapMs: 1500, cold: true });
  });
  it("plan takes gold and the manifest options", () => {
    const a = parseArgs(["plan", "--gold", "g.json", "--out", "p.json", "--max-sites", "10", "--no-discover"]);
    expect(a).toMatchObject({ cmd: "plan", gold: "g.json", out: "p.json", maxSites: 10, discover: false });
  });
  it("rejects an unknown command", () => {
    expect(() => parseArgs(["frobnicate"])).toThrow(/command/);
  });
});

describe("revisitEnv", () => {
  const base = { PATH: "/bin", ANTHROPIC_API_KEY: "k", HTTPS_PROXY: "p", HYPERCRAWL_CAPTCHA_KEY: "c" };
  it("default: no LLM, proxy or captcha credentials reach the server, and the database is the revisit one", () => {
    const e = revisitEnv(base, "https://a.example.test/x", "postgres://db/revisit", false);
    expect(e.ANTHROPIC_API_KEY).toBeUndefined();
    expect(e.HTTPS_PROXY).toBeUndefined();
    expect(e.HYPERCRAWL_CAPTCHA_KEY).toBeUndefined();
    expect(e.DATABASE_URL).toBe("postgres://db/revisit");
    expect(e.PATH).toBe("/bin");
  });
  it("allowLlm keeps the Anthropic key (and only the LLM credentials), still no proxy or captcha", () => {
    const e = revisitEnv(base, "https://a.example.test/x", "postgres://db/revisit", true);
    expect(e.ANTHROPIC_API_KEY).toBe("k");
    expect(e.HTTPS_PROXY).toBeUndefined();
    expect(e.HYPERCRAWL_CAPTCHA_KEY).toBeUndefined();
  });
});

describe("parseArgs llm", () => {
  it("--allow-llm and --max-usd", () => {
    const a = parseArgs(["run", "--plan", "p", "--out", "o", "--allow-llm", "--max-usd", "0.25"]);
    expect(a).toMatchObject({ allowLlm: true, maxUsd: 0.25 });
    expect(parseArgs(["run", "--plan", "p", "--out", "o"])).toMatchObject({ allowLlm: false });
  });
});

describe("visit cost", () => {
  it("the outcome's costUsd and LLM-rung count are recorded", () => {
    const v = parseVisitOutcome({ isError: false, text: outcome({ via: "agent", data: { a: 1 }, costUsd: 0.04, attempts: [{ tier: 1, via: "hydration", ok: false }, { tier: 3, via: "agent", ok: true }] }) });
    expect(v).toMatchObject({ costUsd: 0.04, llmCalls: 1 });
  });
});

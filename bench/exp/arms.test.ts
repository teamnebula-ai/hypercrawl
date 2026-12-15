import { describe, expect, it } from "vitest";
import {
  armEnv,
  browserSecondsFromSamples,
  makeMcpArm,
  makeReadabilityArm,
  parseAcquireResult,
  parseCrawlResult,
  type McpSession,
} from "./arms.js";

const ok = (text: string) => ({ isError: false, text });
const err = (text: string) => ({ isError: true, text });

describe("parseCrawlResult", () => {
  it("success: markdown, not blocked", () => {
    expect(parseCrawlResult(ok("# Hi\n\nbody"))).toMatchObject({ markdown: "# Hi\n\nbody", blocked: false });
  });
  it("challenge and 403/429 envelopes count as the arm judging the page blocked", () => {
    for (const code of ["CHALLENGE", "BLOCKED_403", "BLOCKED_429"]) {
      const r = parseCrawlResult(err(JSON.stringify({ url: "u", blocked: true, code, error: "x" })));
      expect(r).toMatchObject({ markdown: null, blocked: true, code });
    }
  });
  it("transport errors and empty shells are not block calls (null), and keep the code", () => {
    for (const code of ["UNREACHABLE", "TIMEOUT", "UNKNOWN", "EMPTY"]) {
      const r = parseCrawlResult(err(JSON.stringify({ url: "u", blocked: true, code, error: "boom" })));
      expect(r.blocked).toBeNull();
      expect(r.markdown).toBeNull();
      expect(r.code).toBe(code);
      expect(r.error).toContain("boom");
    }
  });
  it("a non-JSON error text is kept as the error, blocked unknown", () => {
    expect(parseCrawlResult(err("Invalid arguments for x"))).toMatchObject({
      markdown: null,
      blocked: null,
      error: "Invalid arguments for x",
    });
  });
});

describe("parseAcquireResult", () => {
  it("a satisfied data intent is a claimed success carrying the payload and the rung path", () => {
    const out = {
      tier: 1, via: "hydration", blocked: false, costUsd: 0, slotSeconds: 0.4,
      data: { price: "42" },
      attempts: [{ tier: 1, via: "hydration", ok: true, slotSeconds: 0.4, costUsd: 0 }],
    };
    const r = parseAcquireResult(ok(JSON.stringify(out)));
    expect(r.claimedSuccess).toBe(true);
    expect(JSON.parse(r.payload)).toEqual({ price: "42" });
    expect(r.path).toEqual(["t1:hydration:ok"]);
    expect(r.slotSeconds).toBe(0.4);
  });
  it("a blocked outcome is not a success and lists why each rung failed", () => {
    const out = {
      tier: 6, via: "none", blocked: true, reason: "x", costUsd: 0, slotSeconds: 0.05,
      attempts: [
        { tier: 1, via: "markdown", ok: false, reason: "intent_not_satisfied" },
        { tier: 3, via: "agent", ok: false, reason: "error" },
      ],
    };
    const r = parseAcquireResult(ok(JSON.stringify(out)));
    expect(r.claimedSuccess).toBe(false);
    expect(r.payload).toBe("");
    expect(r.path).toEqual(["t1:markdown:intent_not_satisfied", "t3:agent:error"]);
  });
  it("unblocked but with no data is not a success (markdown floor)", () => {
    const r = parseAcquireResult(ok(JSON.stringify({ blocked: false, markdown: "# m", attempts: [] })));
    expect(r.claimedSuccess).toBe(false);
  });
  it("an error text yields an error and no data verdict", () => {
    const r = parseAcquireResult(err("APP_DATABASE_URL or DATABASE_URL environment variable is required"));
    expect(r.error).toContain("DATABASE_URL");
    expect(r.claimedSuccess).toBe(false);
  });
});

describe("browserSecondsFromSamples", () => {
  it("counts the time between samples during which a browser descendant existed", () => {
    // sample i covers [t_i, t_{i+1}); the last sample covers nothing
    const s = [
      { t: 0, browser: false },
      { t: 100, browser: true },
      { t: 600, browser: true },
      { t: 1100, browser: false },
      { t: 1300, browser: false },
    ];
    expect(browserSecondsFromSamples(s)).toBeCloseTo(1.0, 5);
  });
  it("is 0 with no samples or no browser", () => {
    expect(browserSecondsFromSamples([])).toBe(0);
    expect(browserSecondsFromSamples([{ t: 0, browser: false }, { t: 50, browser: false }])).toBe(0);
  });
});

describe("armEnv", () => {
  const base = {
    PATH: "/bin",
    ANTHROPIC_API_KEY: "k",
    OPENAI_API_KEY: "k",
    HYPERCRAWL_LLM_PROVIDER: "auto",
    HERMES_LLM_URL: "http://x",
    HYPERCRAWL_ALLOW_PRIVATE_NETWORK: "1",
  };
  it("strips every LLM variable and pins the database", () => {
    const e = armEnv(base, "https://example.org/", "postgres://db/x");
    expect(e.ANTHROPIC_API_KEY).toBeUndefined();
    expect(e.OPENAI_API_KEY).toBeUndefined();
    expect(e.HYPERCRAWL_LLM_PROVIDER).toBeUndefined();
    expect(e.HERMES_LLM_URL).toBeUndefined();
    expect(e.DATABASE_URL).toBe("postgres://db/x");
    expect(e.PATH).toBe("/bin");
  });
  it("pins the crawl toolset so every arm registers the tools the harness calls by name", () => {
    // Phase 7 made the 8 verbs the default surface; hypercrawl_crawl / hypercrawl_acquire are
    // only in the crawl (and legacy) toolsets now, on both A-main and the branch.
    expect(armEnv(base, "https://example.org/", "d").HYPERCRAWL_TOOLSETS).toBe("crawl");
    expect(armEnv({ ...base, HYPERCRAWL_TOOLSETS: "verbs" }, "https://example.org/", "d").HYPERCRAWL_TOOLSETS).toBe("crawl");
  });
  it("allows the private network only for loopback targets (local fixtures)", () => {
    expect(armEnv(base, "https://example.org/", "d").HYPERCRAWL_ALLOW_PRIVATE_NETWORK).toBeUndefined();
    expect(armEnv({ PATH: "p" }, "http://127.0.0.1:9000/a", "d").HYPERCRAWL_ALLOW_PRIVATE_NETWORK).toBe("1");
    expect(armEnv({ PATH: "p" }, "http://localhost:9000/a", "d").HYPERCRAWL_ALLOW_PRIVATE_NETWORK).toBe("1");
  });
});

function fakeSession(handlers: Record<string, (args: Record<string, unknown>) => Promise<{ isError?: boolean; text: string }>>, opts: { browserSeconds?: number } = {}) {
  const calls: Array<{ tool: string; args: Record<string, unknown>; timeoutMs: number }> = [];
  let closed = false;
  const session: McpSession = {
    async call(tool, args, timeoutMs) {
      calls.push({ tool, args, timeoutMs });
      const h = handlers[tool];
      if (!h) throw new Error(`no handler ${tool}`);
      const r = await h(args);
      return { isError: r.isError ?? false, text: r.text };
    },
    browserSeconds: () => opts.browserSeconds ?? 0,
    async close() { closed = true; },
  };
  return { session, calls, isClosed: () => closed };
}

describe("makeMcpArm", () => {
  const cfg = (s: McpSession, name: "A-main" | "B-branch" = "B-branch") => ({
    name, root: "/r", dbUrl: "postgres://x", openSession: async () => s,
  });

  it("read only (no needle): one crawl call, markdown + blocked=false, session closed", async () => {
    const f = fakeSession({ hypercrawl_crawl: async () => ({ text: "# T\n\nhello" }) }, { browserSeconds: 1.5 });
    const arm = makeMcpArm(cfg(f.session));
    const r = await arm.run("https://example.org/a", { pageId: "p1", round: 2 });
    expect(r).toMatchObject({
      arm: "B-branch", round: 2, pageId: "p1", url: "https://example.org/a",
      blocked: false, markdown: "# T\n\nhello", data: null, fields: null, browserSeconds: 1.5,
    });
    expect(f.calls.map((c) => c.tool)).toEqual(["hypercrawl_crawl"]);
    expect(f.calls[0]!.args).toMatchObject({ url: "https://example.org/a", format: "markdown" });
    expect(r.bytesFetched).toBe(Buffer.byteLength("# T\n\nhello"));
    expect(r.path[0]).toBe("crawl:ok");
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
    expect(new Date(r.startedAt).getTime()).not.toBeNaN();
    expect(f.isClosed()).toBe(true);
    expect(r.error).toBeUndefined();
  });

  it("with a needle: crawl then acquire, passing the needle; data comes from acquire", async () => {
    const f = fakeSession({
      hypercrawl_crawl: async () => ({ text: "page text" }),
      hypercrawl_acquire: async () => ({ text: JSON.stringify({ blocked: false, data: { code: "ZX" }, slotSeconds: 0, attempts: [{ tier: 1, via: "hydration", ok: true }] }) }),
    });
    const r = await makeMcpArm(cfg(f.session, "A-main")).run("https://example.org/a", { needle: "ZX", pageId: "p", round: 1 });
    expect(f.calls.map((c) => c.tool)).toEqual(["hypercrawl_crawl", "hypercrawl_acquire"]);
    expect(f.calls[1]!.args).toMatchObject({ url: "https://example.org/a", needle: "ZX" });
    expect(r.arm).toBe("A-main");
    expect(r.data?.claimedSuccess).toBe(true);
    expect(JSON.parse(r.data!.payload)).toEqual({ code: "ZX" });
    expect(r.path).toContain("t1:hydration:ok");
  });

  it("a blocked crawl is reported as blocked=true with no markdown", async () => {
    const f = fakeSession({
      hypercrawl_crawl: async () => ({ isError: true, text: JSON.stringify({ blocked: true, code: "CHALLENGE", error: "c" }) }),
    });
    const r = await makeMcpArm(cfg(f.session)).run("https://example.org/", { pageId: "p", round: 1 });
    expect(r.blocked).toBe(true);
    expect(r.markdown).toBeNull();
    expect(r.path[0]).toBe("crawl:CHALLENGE");
    expect(r.error).toBeUndefined(); // a verdict, not a harness failure
  });

  it("a call that exceeds the time budget returns an error row and closes the session", async () => {
    const f = fakeSession({ hypercrawl_crawl: () => new Promise(() => {}) });
    const arm = makeMcpArm(cfg(f.session));
    const r = await arm.run("https://example.org/", { pageId: "p", round: 1, timeoutMs: 30 });
    expect(r.error).toMatch(/timeout/i);
    expect(r.markdown).toBeNull();
    expect(f.isClosed()).toBe(true);
  });

  it("a session that cannot open becomes an error row, never a throw", async () => {
    const arm = makeMcpArm({ name: "B-branch", root: "/r", dbUrl: "d", openSession: async () => { throw new Error("spawn failed"); } });
    const r = await arm.run("https://example.org/", { pageId: "p", round: 1 });
    expect(r.error).toContain("spawn failed");
  });

  it("opens the session with the per-url scrubbed env", async () => {
    let seen: { env: Record<string, string | undefined>; root: string } | undefined;
    const f = fakeSession({ hypercrawl_crawl: async () => ({ text: "x" }) });
    const arm = makeMcpArm({
      name: "B-branch", root: "/checkout", dbUrl: "postgres://x/b", baseEnv: { PATH: "p", ANTHROPIC_API_KEY: "k" },
      openSession: async (o) => { seen = o; return f.session; },
    });
    await arm.run("http://127.0.0.1:1234/x", { pageId: "p", round: 1 });
    expect(seen?.root).toBe("/checkout");
    expect(seen?.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(seen?.env.DATABASE_URL).toBe("postgres://x/b");
    expect(seen?.env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK).toBe("1");
  });
});

const ARTICLE = `<!doctype html><html><head><title>Widgets</title></head><body>
<nav><a href="/">Home</a><a href="/x">Shop</a></nav>
<article><h1>Widgets report</h1>
<p>The widget price is 42 dollars and the code is ZX-9917 for everyone who asks about it here today.</p>
<p>A second paragraph that talks about gadgets and gizmos at some length so that the extractor keeps it.</p>
<p>A third paragraph with still more words about sprockets, cogs and flanges for the reader to enjoy.</p>
</article><footer>Copyright boilerplate</footer></body></html>`;

function fakeFetch(body: string, init: { status?: number; type?: string } = {}) {
  const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fn = (async (url: string, i?: RequestInit) => {
    seen.push({ url, init: i });
    return new Response(body, { status: init.status ?? 200, headers: { "content-type": init.type ?? "text/html; charset=utf-8" } });
  }) as unknown as typeof fetch;
  return { fn, seen };
}

describe("makeReadabilityArm", () => {
  it("extracts article text as markdown-ish text, blocked=null, no browser", async () => {
    const f = fakeFetch(ARTICLE);
    const r = await makeReadabilityArm({ fetch: f.fn }).run("https://example.org/a", { pageId: "p", round: 3 });
    expect(r.arm).toBe("C-readability");
    expect(r.round).toBe(3);
    expect(r.markdown).toContain("code is ZX-9917");
    expect(r.markdown).toContain("Widgets report");
    expect(r.markdown).not.toContain("Copyright boilerplate");
    expect(r.blocked).toBeNull();
    expect(r.browserSeconds).toBe(0);
    expect(r.fields).toBeNull();
    expect(r.data).toBeNull();
    expect(r.bytesFetched).toBe(Buffer.byteLength(ARTICLE));
    expect(r.path).toEqual(["fetch", "readability"]);
  });

  it("sends an honest descriptive UA and follows redirects", async () => {
    const f = fakeFetch(ARTICLE);
    await makeReadabilityArm({ fetch: f.fn }).run("https://example.org/a", { pageId: "p", round: 1 });
    const init = f.seen[0]!.init!;
    expect(init.redirect).toBe("follow");
    const ua = (init.headers as Record<string, string>)["user-agent"]!;
    expect(ua).toMatch(/HyperCrawl/i);
    expect(ua).not.toMatch(/Chrome\/|Safari\//);
  });

  it("data intent: claimedSuccess iff the needle is in the extracted text", async () => {
    const f = fakeFetch(ARTICLE);
    const arm = makeReadabilityArm({ fetch: f.fn });
    const hit = await arm.run("https://example.org/a", { pageId: "p", round: 1, needle: "ZX-9917" });
    expect(hit.data?.claimedSuccess).toBe(true);
    expect(hit.data?.payload).toContain("ZX-9917");
    const miss = await arm.run("https://example.org/a", { pageId: "p", round: 1, needle: "NOT-THERE" });
    expect(miss.data?.claimedSuccess).toBe(false);
  });

  it("non-HTML content gives no markdown and no throw", async () => {
    const f = fakeFetch("%PDF-1.4", { type: "application/pdf" });
    const r = await makeReadabilityArm({ fetch: f.fn }).run("https://example.org/a.pdf", { pageId: "p", round: 1 });
    expect(r.markdown).toBeNull();
    expect(r.error).toBeUndefined();
    expect(r.path).toContain("non-html");
  });

  it("HTTP errors are recorded with the status; fetch failures become error rows", async () => {
    const r1 = await makeReadabilityArm({ fetch: fakeFetch("denied", { status: 403 }).fn }).run("https://example.org/", { pageId: "p", round: 1 });
    expect(r1.path).toContain("http:403");
    const r2 = await makeReadabilityArm({ fetch: (async () => { throw new Error("ECONNRESET"); }) as unknown as typeof fetch }).run("https://example.org/", { pageId: "p", round: 1 });
    expect(r2.error).toContain("ECONNRESET");
    expect(r2.markdown).toBeNull();
  });

  it("honours the per-call timeout", async () => {
    const hang = ((_u: string, i?: RequestInit) => new Promise((_res, rej) => {
      i?.signal?.addEventListener("abort", () => rej(new Error("aborted")));
    })) as unknown as typeof fetch;
    const r = await makeReadabilityArm({ fetch: hang }).run("https://example.org/", { pageId: "p", round: 1, timeoutMs: 40 });
    expect(r.error).toMatch(/timeout|abort/i);
  });
});

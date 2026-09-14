import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes } from "node:crypto";
import type { FetchOptions } from "@hypercrawl/core";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "@hypercrawl/registry/test-helpers";
import {
  agentCmd,
  buildServeOptions,
  cookiesSyncCmd,
  crawlCmd,
  doctor,
  extractCmd,
  generateCmd,
  toolsCmd,
  validateCdpServePolicy,
} from "./commands.js";
import { authSave } from "./session.js";
import type {
  AgentModel,
  AgentResult,
  AssistantTurn,
  PageDriver,
  PageSnapshot,
} from "@hypercrawl/agent";

// Single ephemeral Postgres + a fixed session key for the DB-touching commands.
// Each DB-touching test uses its own tenant (via HYPERCRAWL_TENANT_ID) so the
// shared database doesn't bleed rows between cases. Commands resolve the DB
// through the lazy getDb() singleton, so DATABASE_URL must be set before any run
// (startRegistryTestDb sets it on process.env).
// The DB-touching command suites need testcontainers (Docker). Skip them where
// no container runtime is reachable; the pure suites (doctor, cookiesSyncCmd,
// buildServeOptions) still run. See hasContainerRuntime.
const RUN = hasContainerRuntime();
let env: RegistryTestEnv;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb([
      "cli-tools-empty",
      "cli-gen",
      "cli-extract",
      "cli-extract-missing",
      "cli-crawl-auth",
      "cli-crawl-noauth",
      "cli-crawl-www",
      "cli-crawl-page",
    ]);
    process.env.SESSION_ENC_KEY = randomBytes(32).toString("hex");
  }, 180_000);

  afterAll(async () => {
    await stopRegistryTestDb(env);
    delete process.env.SESSION_ENC_KEY;
  });
}

describe("doctor", () => {
  it("reports node + data dir + anthropic key status", async () => {
    const out = await doctor({ HYPERCRAWL_DATA_DIR: "/tmp/hc-doctor-1", ANTHROPIC_API_KEY: "sk-x" });
    expect(out).toContain("Node");
    expect(out).toContain("/tmp/hc-doctor-1");
    expect(out).toContain("Anthropic key: present");
  });
  it("flags a missing anthropic key", async () => {
    const out = await doctor({ HYPERCRAWL_DATA_DIR: "/tmp/hc-doctor-2" });
    expect(out).toContain("Anthropic key: MISSING");
  });
});

describe.skipIf(!RUN)("toolsCmd", () => {
  it("reports an empty registry for a fresh tenant", async () => {
    const out = await toolsCmd({ HYPERCRAWL_TENANT_ID: "cli-tools-empty" }, undefined);
    expect(out).toContain("No tools");
  });
});

const cannedTools = JSON.stringify({
  tools: [{
    name: "x_titles",
    description: "Extract h1 titles.",
    inputSchema: { type: "object", properties: {}, required: [] },
    _ghost_meta: {
      domain: "x.com", url_pattern: "x.com/",
      type: "extract", version: 1, generated_at: "2026-05-27T00:00:00.000Z",
      selectors: { titles: { primary: { method: "by_context", selector: "h1", confidence: 0.9 }, fallbacks: [] } },
    },
  }],
});

describe.skipIf(!RUN)("generateCmd", () => {
  it("writes a generated template to the registry (DI llm + fetchHtml)", async () => {
    const tenantEnv = { HYPERCRAWL_TENANT_ID: "cli-gen" };
    const out = await generateCmd(
      tenantEnv,
      "https://x.com/",
      { llm: { complete: async () => cannedTools }, fetchHtml: async () => "<h1>hi</h1>" },
    );
    expect(out).toContain("x_titles");
    expect(await toolsCmd(tenantEnv, undefined)).toContain("x_titles");
  });
  it("reports a clear missing-key message when no Anthropic key and no llm injected", async () => {
    const out = await generateCmd({ HYPERCRAWL_TENANT_ID: "cli-gen" }, "https://x.com/");
    expect(out).toContain("ANTHROPIC_API_KEY");
  });
});

describe.skipIf(!RUN)("extractCmd", () => {
  it("runs an extract tool against fetched HTML (DI fetchHtml)", async () => {
    const tenantEnv = { HYPERCRAWL_TENANT_ID: "cli-extract" };
    // Seed the tool via generate (DI), then extract against it.
    await generateCmd(
      tenantEnv,
      "https://x.com/",
      { llm: { complete: async () => cannedTools }, fetchHtml: async () => "<h1>hi</h1>" },
    );
    const out = await extractCmd(
      tenantEnv,
      "https://x.com/",
      "x.com",
      "x_titles",
      async () => "<h1>Hi</h1><h1>There</h1>",
    );
    expect(out).toContain("Hi");
    expect(out).toContain("There");
  });
  it("reports tool-not-found clearly", async () => {
    const out = await extractCmd(
      { HYPERCRAWL_TENANT_ID: "cli-extract-missing" },
      "https://x.com/",
      "x.com",
      "nope",
      async () => "",
    );
    expect(out).toContain("not found");
  });
});

describe("cookiesSyncCmd", () => {
  it("returns cookies as JSON via injected pullCookies", async () => {
    const out = await cookiesSyncCmd(
      {},
      "github.com",
      { pullCookies: async (d) => [{ name: "s", value: "v", domain: d, path: "/" }] },
    );
    expect(out).toContain("github.com");
    expect(out).toContain('"name": "s"');
  });
});

describe.skipIf(!RUN)("crawlCmd", () => {
  const saveSession = (tenant: string) =>
    authSave({ HYPERCRAWL_TENANT_ID: tenant }, "example.com", {
      pullCookies: async () => [
        { name: "sid", value: "abc", domain: ".example.com", path: "/", httpOnly: true, secure: true },
      ],
    });

  it("passes a saved session as storageState to the single-page fetcher", async () => {
    const tenant = "cli-crawl-auth";
    await saveSession(tenant);
    let seen: FetchOptions | undefined;
    await crawlCmd({ HYPERCRAWL_TENANT_ID: tenant }, "https://example.com/page", "html", {
      fetchHtml: async (_u, o) => { seen = o; return "<html></html>"; },
    });
    expect(seen?.storageState).toBeDefined();
    expect((seen!.storageState!.cookies[0] as { name: string }).name).toBe("sid");
  });

  it("omits storageState when no session is saved for the host", async () => {
    let seen: FetchOptions | undefined;
    await crawlCmd({ HYPERCRAWL_TENANT_ID: "cli-crawl-noauth" }, "https://nope.example.org/", "html", {
      fetchHtml: async (_u, o) => { seen = o; return ""; },
    });
    expect(seen?.storageState).toBeUndefined();
  });

  it("matches a session saved without www when crawling the www host", async () => {
    const tenant = "cli-crawl-www";
    await saveSession(tenant);
    let seen: FetchOptions | undefined;
    await crawlCmd({ HYPERCRAWL_TENANT_ID: tenant }, "https://www.example.com/", "html", {
      fetchHtml: async (_u, o) => { seen = o; return ""; },
    });
    expect(seen?.storageState).toBeDefined();
  });

  it("passes storageState to the paginated fetcher too", async () => {
    const tenant = "cli-crawl-page";
    await saveSession(tenant);
    let seen: (FetchOptions & { paginate?: { nextSelector: string } }) | undefined;
    await crawlCmd({ HYPERCRAWL_TENANT_ID: tenant }, "https://example.com/", "html", {
      paginate: { nextSelector: "a.next" },
      fetchPages: async (_u, o) => { seen = o; return ["<p>1</p>"]; },
    });
    expect(seen?.storageState).toBeDefined();
    expect(seen?.paginate?.nextSelector).toBe("a.next");
  });
});

describe.skipIf(!RUN)("agentCmd", () => {
  // A scripted model that immediately finishes with structured data.
  function fakeModel(turn: AssistantTurn): AgentModel {
    let called = false;
    return {
      async step() {
        if (called) throw new Error("model.step called twice");
        called = true;
        return turn;
      },
    };
  }

  // A recording driver that captures navigate() targets.
  function fakeDriver(): { driver: PageDriver; navigations: string[]; url: string } {
    const navigations: string[] = [];
    let url = "about:blank";
    const snap: PageSnapshot = { url: "https://example.com/", title: "Example", markdown: "# Example", elements: [] };
    const driver: PageDriver = {
      async navigate(p) { navigations.push(p.url); url = p.url; return { text: "navigated" }; },
      async click() { return {}; },
      async type() { return {}; },
      async scroll() { return {}; },
      async key() { return {}; },
      async openTab() { return {}; },
      async switchTab() { return {}; },
      async readPage() { return { ...snap, url }; },
      async screenshot() { return ""; },
      async solveCaptcha() { return { text: "no solvable captcha detected on this page" }; },
      async select() { return { ok: false, error: "not implemented in fake" }; },
      async evaluate() { return { ok: false, error: "not implemented in fake" }; },
      async download() { return { ok: false, error: "not implemented in fake" }; },
      async upload() { return { ok: false, error: "not implemented in fake" }; },
      async listTabs() { return []; },
      async closeTab() { return { ok: false, error: "not implemented in fake" }; },
      currentUrl() { return url; },
    };
    return { driver, get navigations() { return navigations; }, get url() { return url; } };
  }

  const finishTurn: AssistantTurn = {
    text: "done",
    toolCalls: [{ id: "t1", name: "finish", input: { data: { ok: true }, summary: "done" } }],
    stopReason: "tool_use",
    usdCost: 0.01,
  };

  it("builds config from args/env, runs runAgent, and prints JSON AgentResult", async () => {
    const fd = fakeDriver();
    // tenant 'cli-crawl-noauth' has no session -> agentCmd seeds none.
    const out = await agentCmd({ HYPERCRAWL_TENANT_ID: "cli-crawl-noauth" }, "https://example.com/search", {
      goal: "find the thing",
      model: fakeModel(finishTurn),
      driver: fd.driver,
    });
    const parsed = JSON.parse(out) as AgentResult;
    expect(parsed.stoppedReason).toBe("finished");
    expect(parsed.data).toEqual({ ok: true });
    // navigated to the start URL as the seed action.
    expect(fd.navigations[0]).toBe("https://example.com/search");
  });

  it("defaults allowDomains to the start-url host and threads explicit caps into the guard", async () => {
    let seenAllowDomains: string[] | undefined;
    let seenMaxSteps: number | undefined;
    const fd = fakeDriver();
    const out = await agentCmd({ HYPERCRAWL_TENANT_ID: "cli-crawl-noauth" }, "https://shop.example.com/", {
      goal: "g",
      maxSteps: 7,
      maxUsd: 2.5,
      buildGuard: (cfg) => {
        seenAllowDomains = cfg.allowDomains;
        seenMaxSteps = cfg.maxSteps;
        return undefined; // use default real guard
      },
      model: fakeModel(finishTurn),
      driver: fd.driver,
    });
    JSON.parse(out);
    expect(seenAllowDomains).toEqual(["shop.example.com"]);
    expect(seenMaxSteps).toBe(7);
  });

  it("honors explicit --allow-domains and --allow-actions overrides", async () => {
    let seen: { allowDomains: string[]; allowActions: string[] } | undefined;
    const fd = fakeDriver();
    await agentCmd({ HYPERCRAWL_TENANT_ID: "cli-crawl-noauth" }, "https://a.com/", {
      goal: "g",
      allowDomains: ["a.com", "b.com"],
      allowActions: ["navigate", "read_page", "finish"],
      buildGuard: (cfg) => {
        seen = { allowDomains: cfg.allowDomains, allowActions: cfg.allowActions as string[] };
        return undefined;
      },
      model: fakeModel(finishTurn),
      driver: fd.driver,
    });
    expect(seen?.allowDomains).toEqual(["a.com", "b.com"]);
    expect(seen?.allowActions).toEqual(["navigate", "read_page", "finish"]);
  });
});

describe("buildServeOptions", () => {
  it("defaults to stdio transport", () => {
    expect(buildServeOptions({})).toEqual({ transport: "stdio", httpHost: "127.0.0.1", httpPort: 9967 });
  });
  it("honors --transport http and overrides", () => {
    expect(
      buildServeOptions({}, { transport: "http", httpPort: 8123, httpHost: "0.0.0.0" }),
    ).toEqual({ transport: "http", httpHost: "0.0.0.0", httpPort: 8123 });
  });
  it("derives httpPort from HYPERCRAWL_HTTP_PORT env when set", () => {
    expect(buildServeOptions({ HYPERCRAWL_HTTP_PORT: "9000" }).httpPort).toBe(9000);
  });
  it("derives httpHost from HYPERCRAWL_HTTP_HOST env when set", () => {
    expect(buildServeOptions({ HYPERCRAWL_HTTP_HOST: "10.0.0.5" }).httpHost).toBe("10.0.0.5");
  });
  it("falls back to the default port when HYPERCRAWL_HTTP_PORT is malformed (no NaN leak)", () => {
    // A NaN port leaks into httpServer.listen, which Node coerces to a random
    // ephemeral port — the server binds somewhere other than the logged URL.
    for (const bad of ["5m", "8O8O", "abc", "Infinity", "NaN"]) {
      const { httpPort } = buildServeOptions({ HYPERCRAWL_HTTP_PORT: bad });
      expect(Number.isFinite(httpPort)).toBe(true);
      expect(httpPort).toBe(9967);
    }
  });
  it("treats an empty HYPERCRAWL_HTTP_PORT as unset (default, not port 0)", () => {
    // Number("") === 0, which listen() also coerces to a random ephemeral port.
    expect(buildServeOptions({ HYPERCRAWL_HTTP_PORT: "" }).httpPort).toBe(9967);
    expect(buildServeOptions({ HYPERCRAWL_HTTP_PORT: "   " }).httpPort).toBe(9967);
  });
  it("accepts a whitespace-padded numeric env value", () => {
    expect(buildServeOptions({ HYPERCRAWL_HTTP_PORT: " 9000 " }).httpPort).toBe(9000);
  });
  it("a valid --http-port override wins over a malformed env value", () => {
    expect(buildServeOptions({ HYPERCRAWL_HTTP_PORT: "abc" }, { httpPort: 8123 }).httpPort).toBe(8123);
  });
  it("rejects a finite-but-invalid HYPERCRAWL_HTTP_PORT env, falling back to the default (not port 0)", () => {
    // A finiteness-only guard lets 0 / negatives / out-of-range / fractionals
    // through. Port 0 is the canonical "OS picks a RANDOM ephemeral port" — the
    // exact silent misbinding the guard exists to prevent — and the others are not
    // bindable ports, so every one must fall back to the default.
    for (const bad of ["0", "-1", "70000", "65536", "80.5", "1e6"]) {
      expect(buildServeOptions({ HYPERCRAWL_HTTP_PORT: bad }).httpPort).toBe(9967);
    }
  });
  it("keeps in-range boundary env ports (1 and 65535)", () => {
    expect(buildServeOptions({ HYPERCRAWL_HTTP_PORT: "1" }).httpPort).toBe(1);
    expect(buildServeOptions({ HYPERCRAWL_HTTP_PORT: "65535" }).httpPort).toBe(65535);
  });
  it("throws on a zero / out-of-range --http-port override (explicit arg = hard error)", () => {
    // An explicit CLI arg that is a valid number but an invalid port is a user
    // mistake, not a fall-back case — surface it loudly (mirrors numericOption).
    for (const bad of [0, -1, 70000, 80.5]) {
      expect(() => buildServeOptions({}, { httpPort: bad })).toThrow(/http-port/);
    }
  });
});

describe("validateCdpServePolicy", () => {
  const safeEnv = {
    HYPERCRAWL_BROWSER_CDP: "http://127.0.0.1:9224",
    HYPERCRAWL_BROWSER_CDP_SINGLE_TENANT: "1",
    HYPERCRAWL_AUTH_DISABLED: "1",
    HYPERCRAWL_TENANT_ID: "r2h-linkedin",
  };
  const safeServe = {
    transport: "http" as const,
    httpHost: "127.0.0.1",
    httpPort: 9967,
  };

  it("does nothing when no CDP browser is configured", () => {
    expect(() => validateCdpServePolicy({}, safeServe)).not.toThrow();
  });

  it("accepts an explicitly single-tenant loopback server", () => {
    expect(() => validateCdpServePolicy(safeEnv, safeServe)).not.toThrow();
  });

  it("rejects CDP attach without the explicit single-tenant flag", () => {
    const { HYPERCRAWL_BROWSER_CDP_SINGLE_TENANT: _flag, ...env } = safeEnv;
    expect(() => validateCdpServePolicy(env, safeServe)).toThrow(/SINGLE_TENANT=1/);
  });

  it("rejects CDP attach when request authentication can select callers", () => {
    expect(() =>
      validateCdpServePolicy(
        { ...safeEnv, HYPERCRAWL_AUTH_DISABLED: "0" },
        safeServe,
      ),
    ).toThrow(/AUTH_DISABLED=1/);
  });

  it("rejects CDP attach without an explicit tenant name", () => {
    expect(() =>
      validateCdpServePolicy(
        { ...safeEnv, HYPERCRAWL_TENANT_ID: "" },
        safeServe,
      ),
    ).toThrow(/TENANT_ID/);
  });

  it("accepts an explicit single-tenant stdio operator session", () => {
    const { HYPERCRAWL_AUTH_DISABLED: _auth, ...stdioEnv } = safeEnv;
    expect(() =>
      validateCdpServePolicy(stdioEnv, { ...safeServe, transport: "stdio" }),
    ).not.toThrow();
  });

  it("rejects CDP attach on a non-loopback HTTP listener", () => {
    expect(() =>
      validateCdpServePolicy(safeEnv, { ...safeServe, httpHost: "0.0.0.0" }),
    ).toThrow(/loopback/);
  });
});

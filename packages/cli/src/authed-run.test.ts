/**
 * End-to-end: an authenticated run, and a failed one that says why.
 *
 * The two fixes these cover were found together while getting an authenticated
 * LinkedIn crawl working, and they share a shape: a real problem that presents
 * as a different problem. Everything below runs the WHOLE chain rather than a
 * seam of it — `auth save` through encrypted Postgres, the session lookup's
 * parent-domain walk, a real Chromium context, and a real HTTP origin that
 * decides what to serve by reading the Cookie header it actually received.
 *
 * The authed/unauthed pages deliberately both return 200. That is what made the
 * original bug so expensive: an unauthenticated crawl does not error, it just
 * quietly returns the sign-in page, which reads as an expired login and sends
 * you to re-capture the session — the one action that cannot fix a lookup miss.
 * So the negative control here asserts the sign-in page specifically, not a
 * thrown error.
 *
 * Needs Docker (testcontainers Postgres) and the Playwright Chromium the rest of
 * the suite already uses; skips cleanly without a container runtime.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fetchRenderedHtml, type FetchOptions } from "@hypercrawl/core";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "@hypercrawl/registry/test-helpers";
import { crawlCmd, agentCmd } from "./commands.js";
import { authSave } from "./session.js";
import {
  anthropicLiveEnabled, codexLiveConfig, codexLiveEnabled, observeCodexFetch,
} from "../../agent/src/test-helpers/codex-live.js";
import type {
  AgentModel,
  AgentResult,
  AssistantTurn,
  PageDriver,
  PageSnapshot,
} from "@hypercrawl/agent";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;

/**
 * A reserved-TLD apex we can own outright. Chromium is pointed at the local
 * server with --host-resolver-rules, so the hostname is real to the browser
 * (and therefore to cookie matching) without any DNS or /etc/hosts.
 */
const APEX = "hypercrawl-e2e.test";
const SESSION_COOKIE = "li_at";
const SESSION_TOKEN = "authed-token-value"; // review-gate:allow synthetic test credential

const TENANTS = ["e2e-authed", "e2e-unauthed", "e2e-agent"];

let server: Server;
let port = 0;
/** Every Cookie header the origin was sent, in order — the ground truth. */
const cookieHeaders: Array<string | undefined> = [];

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(TENANTS);
    process.env.SESSION_ENC_KEY = randomBytes(32).toString("hex");

    server = createServer((req, res) => {
      cookieHeaders.push(req.headers.cookie);
      const authed = (req.headers.cookie ?? "").includes(`${SESSION_COOKIE}=${SESSION_TOKEN}`);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      // Both branches are 200 on purpose — see the module docblock.
      res.end(
        authed
          ? "<html><body><h1 id=feed>Your Feed</h1></body></html>"
          : "<html><body><h1 id=authwall>Sign in to continue</h1></body></html>",
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  }, 180_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopRegistryTestDb(env);
    delete process.env.SESSION_ENC_KEY;
  });
}

/** Capture a session for `domain` whose cookie is valid across its subdomains. */
function saveApexSession(tenant: string, domain: string) {
  return authSave({ HYPERCRAWL_TENANT_ID: tenant }, domain, {
    pullCookies: async () => [
      {
        name: SESSION_COOKIE,
        value: SESSION_TOKEN,
        // Leading dot: valid for the apex AND every host under it, which is what
        // a real login cookie looks like and what makes the walk meaningful.
        domain: `.${domain}`,
        path: "/",
        httpOnly: true,
        secure: false,
      },
    ],
  });
}

/**
 * The real fetcher, with one piece of test scaffolding: Chromium resolves our
 * invented hostname to the local server. Nothing about the session path, the
 * context, or the capture is stubbed — `crawlCmd` still does its own lookup and
 * hands the storageState it found straight through.
 */
const realFetchThroughLocalOrigin = (u: string, o?: FetchOptions): Promise<string> =>
  fetchRenderedHtml(u, {
    ...o,
    launch: { args: [`--host-resolver-rules=MAP * 127.0.0.1:${port}`] },
    // Off for speed and determinism; neither touches the session path.
    stealth: false,
    solveChallenge: false,
  });

describe.skipIf(!RUN)("authed crawl, end to end", () => {
  it("serves an apex session to a subdomain host, through a real browser", async () => {
    const tenant = "e2e-authed";
    await saveApexSession(tenant, APEX);

    // `m.` is the case that matters: every caller strips a leading `www.` before
    // looking a session up, so www would pass even with an exact-match store.
    // Nothing rescues `m.` but the parent walk.
    const html = await crawlCmd(
      { HYPERCRAWL_TENANT_ID: tenant },
      `http://m.${APEX}:${port}/feed`,
      "html",
      { fetchHtml: realFetchThroughLocalOrigin },
    );

    expect(html).toContain("Your Feed");
    expect(html).not.toContain("Sign in to continue");
    // The origin really received the cookie — not just "a storageState was passed".
    expect(cookieHeaders.at(-1)).toContain(`${SESSION_COOKIE}=${SESSION_TOKEN}`);
  }, 60_000);

  it("still serves it to the reported www host", async () => {
    const tenant = "e2e-authed";
    const html = await crawlCmd(
      { HYPERCRAWL_TENANT_ID: tenant },
      `http://www.${APEX}:${port}/feed`,
      "html",
      { fetchHtml: realFetchThroughLocalOrigin },
    );
    expect(html).toContain("Your Feed");
  }, 60_000);

  it("without a session the same crawl quietly returns the sign-in page", async () => {
    // The negative control, and the exact symptom the bug produced: a 200, no
    // error, and content that looks like an expired login.
    const html = await crawlCmd(
      { HYPERCRAWL_TENANT_ID: "e2e-unauthed" },
      `http://m.${APEX}:${port}/feed`,
      "html",
      { fetchHtml: realFetchThroughLocalOrigin },
    );
    expect(html).toContain("Sign in to continue");
    expect(html).not.toContain("Your Feed");
    expect(cookieHeaders.at(-1) ?? "").not.toContain(SESSION_COOKIE);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// A failed agent run says why
// ---------------------------------------------------------------------------

/** A driver that records navigations and reports a stable page. */
function fakeDriver(): { driver: PageDriver; navigations: string[] } {
  const navigations: string[] = [];
  let url = "about:blank";
  const snap: PageSnapshot = { url: "", title: "Example", markdown: "# Example", elements: [] };
  const driver: PageDriver = {
    async navigate(p) {
      navigations.push(p.url);
      url = p.url;
      return { text: "navigated" };
    },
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
  return { driver, navigations };
}

/** A model that throws on its first call, the way a dead API key does. */
function throwingModel(err: unknown): AgentModel {
  return {
    async step(): Promise<AssistantTurn> {
      throw err;
    },
  };
}

/** Run the agent through the CLI and parse the JSON it prints. */
async function runAgentCmd(model: AgentModel): Promise<AgentResult> {
  const out = await agentCmd({ HYPERCRAWL_TENANT_ID: "e2e-agent" }, "https://example.com/search", {
    goal: "find the thing",
    model,
    driver: fakeDriver().driver,
  });
  return JSON.parse(out) as AgentResult;
}

describe.skipIf(!RUN)("a failed agent run reports its cause", () => {
  it("carries the reason out of a first-call failure", async () => {
    const parsed = await runAgentCmd(
      throwingModel(
        new Error('401 {"type":"authentication_error","message":"invalid x-api-key"}'),
      ),
    );
    expect(parsed.stoppedReason).toBe("error");
    expect(parsed.steps).toBe(0);
    expect(parsed.error).toContain("invalid x-api-key");
  });

  it("makes three different failures distinguishable", async () => {
    // The whole point of the fix. These three used to serialize identically to
    // {stoppedReason:"error", steps:0} — and identically to a bug in the loop.
    const causes = [
      new Error('401 {"type":"authentication_error","message":"invalid x-api-key"}'),
      new Error("connect ECONNREFUSED 127.0.0.1:443"),
      new Error('400 {"type":"invalid_request_error","message":"max_tokens: must be >= 1"}'),
    ];
    const errors: string[] = [];
    for (const cause of causes) {
      const parsed = await runAgentCmd(throwingModel(cause));
      expect(parsed.stoppedReason).toBe("error");
      expect(parsed.error, cause.message).toBeTruthy();
      errors.push(parsed.error!);
    }
    expect(new Set(errors).size).toBe(3);
    expect(errors[0]).toContain("authentication_error");
    expect(errors[1]).toContain("ECONNREFUSED");
    expect(errors[2]).toContain("invalid_request_error");
  });

  it("carries a non-Error throw as its text", async () => {
    const parsed = await runAgentCmd(throwingModel("upstream returned nothing"));
    expect(parsed.error).toBe("upstream returned nothing");
  });

  it("reports the steps already taken when the failure comes mid-run", async () => {
    // Not only the steps:0 case — a run that got somewhere and then died must
    // keep both its progress and its cause.
    let calls = 0;
    const model: AgentModel = {
      async step(): Promise<AssistantTurn> {
        calls += 1;
        if (calls === 1) {
          return {
            text: "",
            toolCalls: [{ id: "t1", name: "read_page", input: {} }],
            stopReason: "tool_use",
            usdCost: 0.01,
          };
        }
        throw new Error("529 overloaded_error");
      },
    };
    const parsed = await runAgentCmd(model);
    expect(parsed.stoppedReason).toBe("error");
    expect(parsed.steps).toBe(1);
    expect(parsed.usdSpent).toBeGreaterThan(0);
    expect(parsed.error).toContain("overloaded_error");
  });

  it("omits error entirely on a run that finished", async () => {
    const model: AgentModel = {
      async step(): Promise<AssistantTurn> {
        return {
          text: "done",
          toolCalls: [{ id: "t1", name: "finish", input: { data: { ok: true }, summary: "done" } }],
          stopReason: "tool_use",
          usdCost: 0.01,
        };
      },
    };
    const parsed = await runAgentCmd(model);
    expect(parsed.stoppedReason).toBe("finished");
    expect("error" in parsed).toBe(false);
  });
});

/**
 * The literal reported scenario — a real Anthropic client with a dead key,
 * against the real endpoint. Vendor-specific opt-in (HYPERCRAWL_E2E_ANTHROPIC=1) because it needs
 * outbound network; everything it proves about the plumbing is already covered
 * above with the client faked.
 */
describe.skipIf(!RUN || !anthropicLiveEnabled(process.env))(
  "a dead ANTHROPIC_API_KEY (live)",
  () => {
    it("names the authentication failure instead of reporting a bare error", async () => {
      const out = await agentCmd(
        { HYPERCRAWL_TENANT_ID: "e2e-agent", ANTHROPIC_API_KEY: "sk-ant-api03-invalid-key" }, // review-gate:allow synthetic test credential
        "https://example.com/search",
        { goal: "find the thing", driver: fakeDriver().driver },
      );
      const parsed = JSON.parse(out) as AgentResult;
      expect(parsed.stoppedReason).toBe("error");
      expect(parsed.error ?? "").toMatch(/authentication|api[-_ ]?key|401/i);
    }, 60_000);
  },
);

describe.skipIf(!codexLiveEnabled(process.env))("a rejected Codex native bearer (explicit opt-in)", () => {
  it("names the native authentication failure without sending an image", async () => {
    expect(RUN, "Opted-in native auth test requires the owned Postgres fixture").toBe(true);
    const config = codexLiveConfig(process.env, false);
    const observed = observeCodexFetch({ baseUrl: config.baseUrl, image: false, maxRequests: 1 });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = observed.fetchImpl;
    try {
      const out = await agentCmd({
        HYPERCRAWL_TENANT_ID: "e2e-agent", HYPERCRAWL_LLM_PROVIDER: "hermes",
        HERMES_LLM_API: "native", HERMES_LLM_URL: config.baseUrl,
        HERMES_LLM_MODEL: config.model,
        HERMES_LLM_TOKEN: "hypercrawl-synthetic-invalid-native-bearer", // review-gate:allow synthetic test credential
      }, "https://example.com/search", {
        goal: "find the thing", driver: fakeDriver().driver, maxSteps: 1, timeoutMs: 30_000,
      });
      const parsed = JSON.parse(out) as AgentResult;
      expect(parsed.stoppedReason).toBe("error");
      expect(parsed.error ?? "").toMatch(/401.*unauthorized/i);
      expect(observed.attempts).toBe(1);
      expect(observed.observations).toEqual([{ status: 401, via: null, image: false }]);
      // No model-dispatch claim here: that also requires a deployed auth-before-dispatch source binding.
      console.info("LIVE_CODEX_RECEIPT", JSON.stringify({ kind: "invalid-bearer", attempts: observed.attempts,
        observations: observed.observations }));
    } finally { globalThis.fetch = originalFetch; }
  }, 60_000);
});

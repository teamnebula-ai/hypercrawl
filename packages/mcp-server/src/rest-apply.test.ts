/**
 * REST `POST /apply` gets the duplicate guard hypercrawl_apply got in Phase 7
 * (Phase 8 C4): a confirmed application runs once per derived key (url, profile,
 * context, session) or per the caller's idempotencyKey. A repeat replays the first
 * result, a repeat after a failure is refused as in doubt, and a key reused for a
 * different application is refused. Both surfaces share one guard.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, restApply, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";

const plan = { url: "https://fixture.test/apply", filledFields: [], unmatchedProfileKeys: [], submitTarget: {}, screenshot: "" };
const submitted = () => ({ mode: "submitted", plan, usdSpent: 0 }) as never;

let n = 0;
/** A fresh application per test: the run-once record is process-wide. */
const application = (extra: Record<string, unknown> = {}) => ({
  url: `https://fixture.test/rest-apply-${++n}`,
  profile: { fields: { name: "Ada", email: "ada@example.test" } },
  ...extra,
});

const deps = (executeApplication: unknown) => ({ tenantId: "t", executeApplication: executeApplication as never });

describe("REST POST /apply: derived-key duplicate guard", () => {
  it("a repeated confirmed apply with the same application submits once and replays the first result", async () => {
    const executeApplication = vi.fn(async () => submitted());
    const body = application({ confirm: true });
    const first = await restApply(deps(executeApplication), body);
    const second = await restApply(deps(executeApplication), body);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.json).toEqual(first.json);
    expect(executeApplication).toHaveBeenCalledTimes(1);
  });

  it("concurrent duplicates submit once", async () => {
    const executeApplication = vi.fn(async () => submitted());
    const body = application({ confirm: true });
    const results = await Promise.all([1, 2, 3].map(() => restApply(deps(executeApplication), body)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(executeApplication).toHaveBeenCalledTimes(1);
  });

  it("a different application is a different submission", async () => {
    const executeApplication = vi.fn(async () => submitted());
    const body = application({ confirm: true });
    await restApply(deps(executeApplication), body);
    await restApply(deps(executeApplication), { ...body, profile: { fields: { name: "Bob" } } });
    expect(executeApplication).toHaveBeenCalledTimes(2);
  });

  it("a repeat after a failed confirmed apply is refused as in doubt and does not submit again", async () => {
    const executeApplication = vi.fn(async () => {
      throw new Error("browser crashed after the submit click");
    });
    const body = application({ confirm: true });
    await expect(restApply(deps(executeApplication), body)).rejects.toThrow(/browser crashed/);
    const retry = await restApply(deps(executeApplication), body);
    expect(retry.status).toBe(409);
    expect(retry.json).toMatchObject({ code: "IN_DOUBT" });
    expect(JSON.stringify(retry.json)).toMatch(/may or may not have/);
    expect(executeApplication).toHaveBeenCalledTimes(1);
  });

  it("an explicit idempotencyKey reused for a different application is refused", async () => {
    const executeApplication = vi.fn(async () => submitted());
    const key = `rest-key-${++n}`;
    const first = await restApply(deps(executeApplication), application({ confirm: true, idempotencyKey: key }));
    expect(first.status).toBe(200);
    const reused = await restApply(deps(executeApplication), application({ confirm: true, idempotencyKey: key }));
    expect(reused.status).toBe(409);
    expect(reused.json).toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    expect(executeApplication).toHaveBeenCalledTimes(1);
  });

  it("a dry-run is never recorded: previews repeat, and the same application can confirm after one", async () => {
    const executeApplication = vi.fn(async (c: { confirm?: boolean }) => ({ mode: c.confirm === true ? "submitted" : "dry-run", plan, usdSpent: 0 }) as never);
    const body = application();
    await restApply(deps(executeApplication), body);
    await restApply(deps(executeApplication), body);
    const confirmed = await restApply(deps(executeApplication), { ...body, confirm: true });
    expect(executeApplication).toHaveBeenCalledTimes(3);
    expect(confirmed.json).toMatchObject({ mode: "submitted" });
  });

  it("keeps the request checks: url and profile are required, and idempotencyKey must be a short string", async () => {
    const executeApplication = vi.fn(async () => submitted());
    expect((await restApply(deps(executeApplication), { profile: { fields: {} } })).status).toBe(400);
    expect((await restApply(deps(executeApplication), { url: "https://fixture.test/x" })).status).toBe(400);
    expect((await restApply(deps(executeApplication), application({ confirm: true, idempotencyKey: 7 }))).status).toBe(400);
    expect((await restApply(deps(executeApplication), application({ confirm: true, idempotencyKey: "" }))).status).toBe(400);
    expect(executeApplication).not.toHaveBeenCalled();
  });
});

describe("one guard for both surfaces", () => {
  const closers: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((c) => c()));
  });

  it("an application confirmed through hypercrawl_apply is not submitted again through POST /apply", async () => {
    const executeApplication = vi.fn(async () => submitted());
    const server = createServer({
      version: "test", tenantId: "t", fetchHtml: async () => "<html></html>",
      registry: { listAll: async () => [], findByDomain: async () => [] } as never,
      browserSessions: new BrowserSessionStore({ open: async () => { throw new Error("no browser"); }, maxSessions: 1 }),
      executeApplication: executeApplication as never, toolsets: "agent",
    } as ServerDeps);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "rest-apply-test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    closers.push(() => Promise.all([client.close(), server.close()]));

    const body = application({ confirm: true });
    const viaMcp = await client.callTool({ name: "hypercrawl_apply", arguments: body });
    expect(viaMcp.isError).toBeFalsy();
    const viaRest = await restApply(deps(executeApplication), body);
    expect(viaRest.status).toBe(200);
    expect(executeApplication).toHaveBeenCalledTimes(1);
  });
});

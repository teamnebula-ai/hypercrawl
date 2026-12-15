/**
 * A confirmed apply refused before anything was submitted (the daily spend quota, or no
 * browser-context slot) frees its run-once slot, so a retry after the quota frees runs
 * normally instead of answering IN_DOUBT for 24 hours. A failure after the submission
 * started stays in doubt. Both surfaces: REST POST /apply and the hypercrawl_apply tool.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { setEgressResolver } from "@hypercrawl/core";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, restApply, QuotaExceededError, setBrowserContextGate, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";

const plan = { url: "https://fixture.test/apply", filledFields: [], unmatchedProfileKeys: [], submitTarget: {}, screenshot: "" };
const submitted = () => ({ mode: "submitted", plan, usdSpent: 0 }) as never;

let n = 0;
const application = (extra: Record<string, unknown> = {}) => ({
  url: `https://fixture.test/presubmit-${process.pid}-${++n}`,
  profile: { fields: { name: "Ada", email: "ada@example.test" } },
  confirm: true,
  ...extra,
});

/** A spend budget that is spent for the first `spent` calls, then has $5 left. */
function budget(spent = 1) {
  let calls = 0;
  return vi.fn(async () => {
    calls++;
    if (calls <= spent) throw new QuotaExceededError("usd_per_day", 1, 60);
    return 5;
  });
}

/** A context gate that refuses the first `full` opens, then grants. */
function gate(full = 1) {
  let calls = 0;
  return async () => {
    calls++;
    if (calls <= full) throw new QuotaExceededError("browser_contexts", 1, 5);
    return () => {};
  };
}

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  setEgressResolver(null);
  setBrowserContextGate(undefined);
  await Promise.all(closers.splice(0).map((c) => c()));
});

describe("REST POST /apply: a refusal before submit frees the slot", () => {
  it("the daily spend quota: the retry after the quota frees submits once", async () => {
    const executeApplication = vi.fn(async () => submitted());
    const deps = { tenantId: "t", executeApplication: executeApplication as never, spendBudget: budget() };
    const body = application();
    await expect(restApply(deps, body)).rejects.toBeInstanceOf(QuotaExceededError);
    const retry = await restApply(deps, body);
    expect(retry.status).toBe(200);
    expect(retry.json).toMatchObject({ mode: "submitted" });
    expect(executeApplication).toHaveBeenCalledTimes(1);
  });

  it("no browser-context slot: the retry submits once", async () => {
    setBrowserContextGate(gate());
    const executeApplication = vi.fn(async () => submitted());
    const deps = { tenantId: "t", executeApplication: executeApplication as never };
    const body = application({ idempotencyKey: `slot-${process.pid}-${++n}` });
    await expect(restApply(deps, body)).rejects.toMatchObject({ kind: "browser_contexts" });
    const retry = await restApply(deps, body);
    expect(retry.status).toBe(200);
    expect(executeApplication).toHaveBeenCalledTimes(1);
  });

  it("a duplicate waiting on a refused call gets the refusal, not IN_DOUBT; a later retry submits", async () => {
    const executeApplication = vi.fn(async () => submitted());
    // Resolve the fixture locally. Both calls must reach the same in-flight
    // slot before the quota refusal, regardless of external DNS latency.
    setEgressResolver(async () => [{ address: "93.184.216.34", family: 4 }]);
    const spendBudget = vi.fn(async () => 5).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      throw new QuotaExceededError("usd_per_day", 1, 60);
    });
    const deps = { tenantId: "t", executeApplication: executeApplication as never, spendBudget };
    const body = application();
    const both = await Promise.allSettled([restApply(deps, body), restApply(deps, body)]);
    for (const r of both) {
      expect(r.status).toBe("rejected");
      if (r.status === "rejected") expect(r.reason).toBeInstanceOf(QuotaExceededError);
    }
    expect(spendBudget).toHaveBeenCalledTimes(1);
    expect(executeApplication).not.toHaveBeenCalled();
    const retry = await restApply(deps, body);
    expect(retry.status).toBe(200);
    expect(executeApplication).toHaveBeenCalledTimes(1);
  });

  it("a failure after the submission started stays in doubt", async () => {
    const executeApplication = vi.fn(async () => {
      throw new QuotaExceededError("usd_per_day", 1, 60, "a quota error from inside the run, after it started");
    });
    const deps = { tenantId: "t", executeApplication: executeApplication as never, spendBudget: budget(0) };
    const body = application();
    await expect(restApply(deps, body)).rejects.toBeInstanceOf(QuotaExceededError);
    const retry = await restApply(deps, body);
    expect(retry.status).toBe(409);
    expect(retry.json).toMatchObject({ code: "IN_DOUBT" });
    expect(executeApplication).toHaveBeenCalledTimes(1);
  });
});

describe("hypercrawl_apply: a refusal before submit frees the slot", () => {
  async function connect(extra: Partial<ServerDeps>) {
    const server = createServer({
      version: "test", tenantId: "t", fetchHtml: async () => "<html></html>",
      registry: { listAll: async () => [], findByDomain: async () => [] } as never,
      browserSessions: new BrowserSessionStore({ open: async () => { throw new Error("no browser"); }, maxSessions: 1 }),
      toolsets: "agent", ...extra,
    } as ServerDeps);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "apply-presubmit-test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    closers.push(() => Promise.all([client.close(), server.close()]));
    return client;
  }
  const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");

  it("the daily spend quota: the tool answers quota_exceeded, and the retry submits once", async () => {
    const executeApplication = vi.fn(async () => submitted());
    const client = await connect({ executeApplication: executeApplication as never, spendBudget: budget() });
    const body = application();
    const first = await client.callTool({ name: "hypercrawl_apply", arguments: body });
    expect(first.isError).toBe(true);
    expect(textOf(first)).toMatch(/quota_exceeded/);
    const retry = await client.callTool({ name: "hypercrawl_apply", arguments: body });
    expect(retry.isError, textOf(retry)).toBeFalsy();
    expect(textOf(retry)).toMatch(/submitted/);
    expect(executeApplication).toHaveBeenCalledTimes(1);
  });

  it("no browser-context slot: the retry submits once", async () => {
    setBrowserContextGate(gate());
    const executeApplication = vi.fn(async () => submitted());
    const client = await connect({ executeApplication: executeApplication as never });
    const body = application({ idempotencyKey: `mcp-slot-${process.pid}-${++n}` });
    const first = await client.callTool({ name: "hypercrawl_apply", arguments: body });
    expect(textOf(first)).toMatch(/quota_exceeded/);
    const retry = await client.callTool({ name: "hypercrawl_apply", arguments: body });
    expect(retry.isError, textOf(retry)).toBeFalsy();
    expect(executeApplication).toHaveBeenCalledTimes(1);
  });

  it("a failure after the submission started stays in doubt", async () => {
    const executeApplication = vi.fn(async () => {
      throw new Error("browser crashed after the submit click");
    });
    const client = await connect({ executeApplication: executeApplication as never });
    const body = application();
    await client.callTool({ name: "hypercrawl_apply", arguments: body }).catch(() => undefined);
    const retry = await client.callTool({ name: "hypercrawl_apply", arguments: body });
    expect(retry.isError).toBe(true);
    expect(textOf(retry)).toMatch(/may or may not have gone through/);
    expect(executeApplication).toHaveBeenCalledTimes(1);
  });
});

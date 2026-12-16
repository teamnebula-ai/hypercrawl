import { describe, expect, it, vi } from "vitest";
import { createFlowLog, KEEP } from "./flow-log.js";

describe("createFlowLog", () => {
  function setup(answers: Array<Response | Error>, state: Record<string, unknown> = { serverUrl: "https://hc.example.test", apiKey: "hc_key" }) {
    const sent: Array<{ version: string; events: Array<Record<string, unknown>> }> = [];
    const log = createFlowLog({
      version: "0.9.3", now: () => 1_000,
      storage: { get: async (keys) => Object.fromEntries(keys.map((k) => [k, state[k]])), set: async (patch) => { Object.assign(state, patch); } },
      fetchFn: async (_url, init) => {
        sent.push(JSON.parse(String(init.body)));
        const answer = answers.shift() ?? Response.json({});
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    return { log, sent, state };
  }
  const fail = (reason?: string) => async () => { throw Object.assign(new Error("secret detail"), reason ? { reason } : {}); };

  it("keeps a failure that could not be sent and reports it with the next attempt", async () => {
    const f = setup([new TypeError("offline")]);
    await expect(f.log.track("save_login", "reddit.com", fail("network"))).rejects.toThrow("secret detail");
    await vi.waitFor(() => expect(f.state.flowLog).toHaveLength(1));
    expect(await f.log.track("scrape_page", null, async () => "done")).toBe("done");
    await vi.waitFor(() => expect(f.state.flowLog).toEqual([]));
    expect(f.sent[1]).toEqual({ version: "0.9.3", events: [
      { flow: "save_login", at: 1_000, ms: 0, reason: "network", site: "reddit.com" }, { flow: "scrape_page", at: 1_000, ms: 0 },
    ] });
  });

  it("drops events the server calls malformed, caps the rest and leaves out an odd site name", async () => {
    const f = setup([new Response("", { status: 400 }), ...Array.from({ length: KEEP + 5 }, () => new Response("", { status: 404 }))]);
    await f.log.track("save_login", "localhost", async () => 1);
    await vi.waitFor(() => expect(f.sent).toHaveLength(1));
    expect(f.sent[0]!.events[0]).not.toHaveProperty("site");
    for (let i = 0; i < KEEP + 5; i++) await f.log.track("save_login", "x.com", async () => 1);
    await vi.waitFor(() => expect(f.sent).toHaveLength(KEEP + 6));
    expect(f.state.flowLog).toHaveLength(KEEP);
  });

  it("records nothing before a server is set", async () => {
    const f = setup([], {});
    await expect(f.log.track("save_login", "x.com", fail())).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(f.state).toEqual({});
    expect(f.sent).toEqual([]);
  });
});

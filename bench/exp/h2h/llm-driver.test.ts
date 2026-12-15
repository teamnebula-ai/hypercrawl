import { describe, expect, it } from "vitest";
import { Budget, BudgetExceeded, SONNET, priceUsage, runLlmTask, type LlmClient, type LlmMessage } from "./llm-driver.js";
import { RecordingSession, type ToolSession } from "./session.js";
import type { ReadTask } from "./tasks.js";

const read: ReadTask = {
  kind: "read", id: "read.x", goldPageId: "x", url: "https://shop.example.test/p/1", host: "shop.example.test", stratum: "product", needle: "Widget",
};
const long = "# Widget\n\n" + "Widget body text. ".repeat(40);

function session(): ToolSession {
  return {
    async call(tool, args) {
      if (tool === "hypercrawl_read") return { isError: false, text: long };
      if (tool === "hypercrawl_data") return { isError: false, text: JSON.stringify({ source: "hydration", data: { name: "Widget", args } }) };
      return { isError: true, text: "unknown" };
    },
    async listTools() {
      return [
        { name: "hypercrawl_read", description: "read", inputSchema: { type: "object", properties: { url: { type: "string" } } } },
        { name: "hypercrawl_data", description: "data", inputSchema: { type: "object", properties: { url: { type: "string" } } } },
        { name: "hypercrawl_linkedin_read", description: "li", inputSchema: { type: "object" } },
      ];
    },
    async close() {},
  };
}

const usage = (i: number, o: number) => ({ input_tokens: i, output_tokens: o, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });

/** A scripted client: returns the queued messages in order and records each request. */
function mock(replies: LlmMessage[]): LlmClient & { requests: Array<Record<string, unknown>> } {
  const requests: Array<Record<string, unknown>> = [];
  return {
    requests,
    messages: {
      async create(params) {
        requests.push(JSON.parse(JSON.stringify(params)));
        const r = replies.shift();
        if (!r) throw new Error("no more replies");
        return r;
      },
    },
  };
}

describe("priceUsage", () => {
  it("prices Sonnet tokens at list prices", () => {
    expect(SONNET.model).toMatch(/^claude-sonnet-/);
    const usd = priceUsage(SONNET, { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 });
    expect(usd).toBeCloseTo(SONNET.inputPerM + SONNET.outputPerM + SONNET.cacheWritePerM + SONNET.cacheReadPerM, 9);
  });
});

describe("Budget", () => {
  it("refuses a call whose worst case would go over the cap, before it is made", () => {
    const b = new Budget(0.01, SONNET);
    expect(() => b.reserve(1000, 100)).not.toThrow();
    b.add({ input_tokens: 1000, output_tokens: 100 });
    expect(b.spentUsd).toBeCloseTo((1000 * SONNET.inputPerM + 100 * SONNET.outputPerM) / 1e6, 12);
    expect(() => b.reserve(10_000, 1000)).toThrow(BudgetExceeded);
  });
});

describe("runLlmTask", () => {
  it("runs the tool loop over the 8 verbs, counts tokens and dollars, and derives the read result from its tool calls", async () => {
    const client = mock([
      {
        stop_reason: "tool_use", usage: usage(1200, 80),
        content: [
          { type: "text", text: "Reading." },
          { type: "tool_use", id: "t1", name: "hypercrawl_read", input: { url: read.url } },
          { type: "tool_use", id: "t2", name: "hypercrawl_data", input: { url: read.url, needle: "Widget" } },
        ],
      },
      { stop_reason: "end_turn", usage: usage(2500, 40), content: [{ type: "text", text: 'Done. {"blocked": false}' }] },
    ]);
    const budget = new Budget(1, SONNET);
    const out = await runLlmTask(read, { session: new RecordingSession(session()), client, budget, timeoutMs: 5000 });
    expect(client.requests).toHaveLength(2);
    const tools = (client.requests[0]!.tools as Array<{ name: string }>).map((t) => t.name);
    expect(tools).toEqual(["hypercrawl_read", "hypercrawl_data"]);
    expect(client.requests[0]!.model).toBe(SONNET.model);
    const second = client.requests[1]!.messages as Array<{ role: string; content: unknown }>;
    expect(second.at(-1)!.role).toBe("user");
    expect(JSON.stringify(second.at(-1)!.content)).toContain("tool_result");
    expect(out.toolCalls).toBe(2);
    expect(out.tokens).toMatchObject({ input: 3700, output: 120, total: 3820 });
    expect(out.usd).toBeCloseTo((3700 * SONNET.inputPerM + 120 * SONNET.outputPerM) / 1e6, 12);
    expect(out.armResult?.markdown).toBe(long);
    expect(out.armResult?.data?.claimedSuccess).toBe(true);
    expect(out.claim).toEqual({ blocked: false });
    expect(out.error).toBeUndefined();
  });

  it("stops before a model call that could break the cap and reports budget_exceeded", async () => {
    const client = mock([{ stop_reason: "end_turn", usage: usage(1, 1), content: [{ type: "text", text: "{}" }] }]);
    const out = await runLlmTask(read, { session: new RecordingSession(session()), client, budget: new Budget(0.0001, SONNET), timeoutMs: 5000 });
    expect(client.requests).toHaveLength(0);
    expect(out.error).toMatch(/budget_exceeded/);
    expect(out.budgetExceeded).toBe(true);
  });

  it("returns a tool error to the model as an is_error tool_result instead of crashing", async () => {
    const client = mock([
      { stop_reason: "tool_use", usage: usage(10, 10), content: [{ type: "tool_use", id: "t1", name: "hypercrawl_nope", input: {} }] },
      { stop_reason: "end_turn", usage: usage(10, 10), content: [{ type: "text", text: '{"done": false}' }] },
    ]);
    const out = await runLlmTask(read, { session: new RecordingSession(session()), client, budget: new Budget(1, SONNET), timeoutMs: 5000 });
    const msgs = client.requests[1]!.messages as Array<{ content: Array<{ type: string; is_error?: boolean }> }>;
    expect(msgs.at(-1)!.content[0]).toMatchObject({ type: "tool_result", is_error: true });
    expect(out.claim).toEqual({ done: false });
  });
});

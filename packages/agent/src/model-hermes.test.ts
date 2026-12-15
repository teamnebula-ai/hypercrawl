/**
 * @hypercrawl/agent — model-hermes.test.ts
 *
 * Unit tests for the Hermes ReAct-over-text AgentModel shim. The transport is
 * injected so these run with NO network and NO Math.random/Date: a fake returns
 * a scripted raw text reply. We assert:
 *   (a) a scripted tool action -> correct synthetic ToolCall (name+input, id hc-1)
 *   (b) a finish -> a real `finish` ToolCall (canonical AND legacy shapes), so
 *       the loop terminates instead of spinning to max_steps (F6)
 *   (c) malformed JSON -> end_turn with the raw text, no toolCalls
 *   (d) an unknown tool name -> end_turn text (NOT a bogus ToolCall)
 *   (e) buildHermesPrompt surfaces the tool names + the one-JSON-object rule
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  createHermesAgentModel,
  buildHermesPrompt,
  parseHermesAction,
  type HermesTransport,
} from "./model-hermes.js";
import { BROWSER_TOOL_SPECS } from "@hypercrawl/browser";
import type { AgentMessage, ToolSpec } from "@hypercrawl/browser";

const tools: ToolSpec[] = BROWSER_TOOL_SPECS;

/** A transport that always returns the same scripted raw reply. */
function scripted(raw: string): HermesTransport {
  return async () => raw;
}

const messages: AgentMessage[] = [
  { role: "user", content: [{ type: "text", text: "go read the page" }] },
];

describe("createHermesAgentModel.step", () => {
  it("(a) maps a scripted tool action into a deterministic synthetic ToolCall", async () => {
    const model = createHermesAgentModel({
      baseUrl: "http://hermes.test",
      transport: scripted('{"tool":"navigate","input":{"url":"https://example.com"}}'),
    });
    const turn = await model.step(messages, tools);
    expect(turn.stopReason).toBe("tool_use");
    expect(turn.text).toBe("");
    expect(turn.usdCost).toBe(0);
    expect(turn.toolCalls).toHaveLength(1);
    expect(turn.toolCalls[0]).toEqual({
      id: "hc-1",
      name: "navigate",
      input: { url: "https://example.com" },
    });
  });

  it("increments the synthetic id deterministically across steps (hc-1, hc-2)", async () => {
    const model = createHermesAgentModel({
      baseUrl: "http://hermes.test",
      transport: scripted('{"tool":"read_page","input":{}}'),
    });
    const first = await model.step(messages, tools);
    const second = await model.step(messages, tools);
    expect(first.toolCalls[0]?.id).toBe("hc-1");
    expect(second.toolCalls[0]?.id).toBe("hc-2");
  });

  it("(b) maps a canonical finish tool call into a real finish ToolCall", async () => {
    const model = createHermesAgentModel({
      baseUrl: "http://hermes.test",
      transport: scripted('{"tool":"finish","input":{"data":{"answer":"42"}}}'),
    });
    const turn = await model.step(messages, tools);
    expect(turn.stopReason).toBe("tool_use");
    expect(turn.toolCalls).toEqual([
      { id: "hc-1", name: "finish", input: { data: { answer: "42" } } },
    ]);
    expect(turn.usdCost).toBe(0);
  });

  it("(b) remaps a LEGACY {finish:true,answer} reply to a finish ToolCall (F6)", async () => {
    const model = createHermesAgentModel({
      baseUrl: "http://hermes.test",
      transport: scripted('{"finish":true,"answer":"all done"}'),
    });
    const turn = await model.step(messages, tools);
    // Was: end_turn with no toolCalls, which spun the loop to max_steps and
    // returned no data. Now a real finish ToolCall the loop terminates on.
    expect(turn.stopReason).toBe("tool_use");
    expect(turn.toolCalls).toEqual([
      { id: "hc-1", name: "finish", input: { data: "all done" } },
    ]);
  });

  it("remaps a legacy finish with an object answer (data is any JSON, no stringify)", async () => {
    const model = createHermesAgentModel({
      baseUrl: "http://hermes.test",
      transport: scripted('{"finish":true,"answer":{"count":3}}'),
    });
    const turn = await model.step(messages, tools);
    expect(turn.toolCalls).toEqual([
      { id: "hc-1", name: "finish", input: { data: { count: 3 } } },
    ]);
  });

  it("(c) treats malformed JSON as end_turn text with no toolCalls", async () => {
    const raw = "this is not json at all";
    const model = createHermesAgentModel({
      baseUrl: "http://hermes.test",
      transport: scripted(raw),
    });
    const turn = await model.step(messages, tools);
    expect(turn.stopReason).toBe("end_turn");
    expect(turn.text).toBe(raw);
    expect(turn.toolCalls).toEqual([]);
  });

  it("(d) treats an unknown tool name as end_turn text (no bogus ToolCall)", async () => {
    const raw = '{"tool":"teleport","input":{"to":"mars"}}';
    const model = createHermesAgentModel({
      baseUrl: "http://hermes.test",
      transport: scripted(raw),
    });
    const turn = await model.step(messages, tools);
    expect(turn.stopReason).toBe("end_turn");
    expect(turn.toolCalls).toEqual([]);
    expect(turn.text).toBe(raw);
  });

  it("forwards the configured model to the transport", async () => {
    let captured: { system: string; prompt: string; model?: string } | null = null;
    const transport: HermesTransport = async (body) => {
      captured = body;
      return '{"finish":true,"answer":"ok"}';
    };
    const model = createHermesAgentModel({
      baseUrl: "http://hermes.test",
      model: "hermes-3",
      transport,
    });
    await model.step(messages, tools);
    expect(captured).not.toBeNull();
    expect(captured!.model).toBe("hermes-3");
  });
});

describe("parseHermesAction", () => {
  it("parses a tool action and defaults input to {} when omitted", () => {
    expect(parseHermesAction('{"tool":"read_page"}')).toEqual({
      kind: "tool",
      name: "read_page",
      input: {},
    });
  });

  it("parses a canonical finish tool call", () => {
    expect(parseHermesAction('{"tool":"finish","input":{"data":42}}')).toEqual({
      kind: "tool",
      name: "finish",
      input: { data: 42 },
    });
  });

  it("remaps a legacy {finish:true,answer} to a finish tool action (F6)", () => {
    expect(parseHermesAction('{"finish":true,"answer":42}')).toEqual({
      kind: "tool",
      name: "finish",
      input: { data: 42 },
    });
  });

  it("remaps a bare {finish:true} (no answer) to finish with data:null", () => {
    expect(parseHermesAction('{"finish":true}')).toEqual({
      kind: "tool",
      name: "finish",
      input: { data: null },
    });
  });

  it("strips code fences before parsing", () => {
    const raw = '```json\n{"tool":"click","input":{"ref":"e1"}}\n```';
    expect(parseHermesAction(raw)).toEqual({
      kind: "tool",
      name: "click",
      input: { ref: "e1" },
    });
  });

  it("strips a single-line code fence (no newline) instead of eating the whole payload", () => {
    // A compact one-line fence `\`\`\`{...}\`\`\`` (no newline after the opening fence) —
    // a habit of smaller/quantized models. The old opening-strip regex `^\`\`\`[^\n]*\n?`
    // greedily consumed the entire line, leaving "" → JSON.parse failed → the whole
    // action (including finish) was lost and the loop spun to max_steps (F6).
    const raw = '```{"tool":"finish","input":{"data":42}}```';
    expect(parseHermesAction(raw)).toEqual({
      kind: "tool",
      name: "finish",
      input: { data: 42 },
    });
  });

  it("strips a single-line code fence carrying a language tag", () => {
    const raw = '```json {"tool":"click","input":{"ref":"e1"}}```';
    expect(parseHermesAction(raw)).toEqual({
      kind: "tool",
      name: "click",
      input: { ref: "e1" },
    });
  });

  it("preserves an inline ``` inside a fenced JSON string value (closing fence anchored to the end)", () => {
    const raw = '```json\n{"tool":"finish","input":{"data":"see ```code``` here"}}\n```';
    expect(parseHermesAction(raw)).toEqual({
      kind: "tool",
      name: "finish",
      input: { data: "see ```code``` here" },
    });
  });

  it("returns kind text for malformed JSON", () => {
    expect(parseHermesAction("nope")).toEqual({ kind: "text", text: "nope" });
  });

  it("returns kind text for an unknown tool name", () => {
    const raw = '{"tool":"fly","input":{}}';
    expect(parseHermesAction(raw)).toEqual({ kind: "text", text: raw });
  });
});

describe("buildHermesPrompt", () => {
  it("(e) includes each tool name and the one-JSON-object instruction", () => {
    const { system, prompt } = buildHermesPrompt(messages, tools);
    for (const t of tools) {
      expect(system).toContain(t.name);
    }
    // the strict output contract is spelled out
    expect(system).toContain("EXACTLY ONE JSON object");
    expect(system).toContain('{"tool":"<name>","input":{...}}');
    // finishing is a finish TOOL call now (not a bare {finish:true})
    expect(system).toContain('{"tool":"finish","input":{"data":<your final answer>}}');
    expect(system).not.toContain('{"finish":true');
    // DOM-only note (no screenshots)
    expect(system.toLowerCase()).toContain("dom-only");
    // the transcript text is serialized into the prompt
    expect(prompt).toContain("go read the page");
  });

  it("serializes assistant tool_use and tool_result, and skips images", () => {
    const transcript: AgentMessage[] = [
      { role: "user", content: [{ type: "text", text: "start" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "navigating" },
          {
            type: "tool_use",
            toolCall: { id: "hc-1", name: "navigate", input: { url: "https://x.test" } },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", toolCallId: "hc-1", text: "navigated" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "AAAA" },
          },
        ],
      },
    ];
    const { prompt } = buildHermesPrompt(transcript, tools);
    expect(prompt).toContain('ASSISTANT called navigate({"url":"https://x.test"})');
    expect(prompt).toContain("RESULT[hc-1]: navigated");
    // image data must not leak into the DOM-only prompt
    expect(prompt).not.toContain("AAAA");
  });
});

describe("default HTTP transport shapes", () => {
  const origFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  /** Capture the request the transport makes, and reply with `body`. */
  function stubFetch(status: number, body: unknown) {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url: String(url), init });
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
        text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    return seen;
  }

  const oneStep = (m: ReturnType<typeof createHermesAgentModel>) =>
    m.step(
      [{ role: "user", content: [{ type: "text", text: "go" }] }] as never,
      [{ name: "read_page", description: "read", input_schema: { type: "object", properties: {} } }] as never,
    );

  it("posts /llm/generate and reads .text on the native shape", async () => {
    const seen = stubFetch(200, { text: '{"tool":"read_page","input":{}}' });
    const m = createHermesAgentModel({ baseUrl: "http://h.local", model: "m" });
    const turn = await oneStep(m);
    expect(seen[0]!.url).toBe("http://h.local/llm/generate");
    expect(turn.toolCalls[0]!.name).toBe("read_page");
  });

  it("posts /v1/chat/completions and reads choices[0].message.content on the openai shape", async () => {
    // R2H OS's Hermes serves this API only; /llm/generate there is a 404.
    const seen = stubFetch(200, {
      choices: [{ message: { content: '{"tool":"read_page","input":{}}' } }],
    });
    const m = createHermesAgentModel({ baseUrl: "http://h.local", model: "m", apiShape: "openai" });
    const turn = await oneStep(m);
    expect(seen[0]!.url).toBe("http://h.local/v1/chat/completions");
    const sent = JSON.parse(String(seen[0]!.init.body));
    expect(sent.messages.at(-1).role).toBe("user");
    expect(sent.model).toBe("m");
    expect(turn.toolCalls[0]!.name).toBe("read_page");
  });

  it("strips a trailing slash from the base URL", async () => {
    const seen = stubFetch(200, { text: '{"tool":"read_page","input":{}}' });
    const m = createHermesAgentModel({ baseUrl: "http://h.local/", model: "m" });
    await oneStep(m);
    expect(seen[0]!.url).toBe("http://h.local/llm/generate");
  });

  it("strips a run of trailing slashes and keeps inner ones", async () => {
    const seen = stubFetch(200, { text: '{"tool":"read_page","input":{}}' });
    const m = createHermesAgentModel({ baseUrl: "http://h.local/hermes///", model: "m" });
    await oneStep(m);
    expect(seen[0]!.url).toBe("http://h.local/hermes/llm/generate");
  });

  it("throws on a non-2xx instead of returning an empty completion", async () => {
    // The silent version made a 404 from the wrong path, a 401 from a stale
    // token and an empty completion the same event: "" and a run that stopped
    // with no reason.
    stubFetch(404, "404: Not Found");
    const m = createHermesAgentModel({ baseUrl: "http://h.local", model: "m" });
    await expect(oneStep(m)).rejects.toThrow(/hermes 404/);
  });

  it("points at the openai shape when a native call 404s", async () => {
    stubFetch(404, "nope");
    const m = createHermesAgentModel({ baseUrl: "http://h.local", model: "m" });
    await expect(oneStep(m)).rejects.toThrow(/HERMES_LLM_API=openai/);
  });

  it("does not suggest the openai shape when already using it", async () => {
    stubFetch(404, "nope");
    const m = createHermesAgentModel({ baseUrl: "http://h.local", model: "m", apiShape: "openai" });
    await expect(oneStep(m)).rejects.not.toThrow(/HERMES_LLM_API=openai/);
  });
});

/**
 * Grok (the shim's primary since 2026-11) puts prose before its tool call:
 * "I'll read the page.{"tool":"read_page","input":{}}". The whole-reply parse
 * failed, the call was never executed, and acquire returned the prose as data.
 */
describe("parseHermesAction with prose around the tool call", () => {
  it("runs a tool call that follows a sentence", () => {
    expect(
      parseHermesAction('I\'ll look up the browser tools and read the Hacker News page.{"tool":"read_page","input":{}}'),
    ).toEqual({ kind: "tool", name: "read_page", input: {} });
  });

  it("runs a fenced tool call inside prose, with braces in string values", () => {
    const raw = 'Done reading.\n```json\n{"tool":"finish","input":{"data":{"title":"a {curly} \\"quoted\\" title"}}}\n```\nThat is all.';
    expect(parseHermesAction(raw)).toEqual({
      kind: "tool",
      name: "finish",
      input: { data: { title: 'a {curly} "quoted" title' } },
    });
  });

  it("takes the last valid call when the prose quotes an earlier example", () => {
    const raw = 'The format is {"tool":"<name>"}. Now: {"tool":"navigate","input":{"url":"https://x.test"}}';
    expect(parseHermesAction(raw)).toEqual({ kind: "tool", name: "navigate", input: { url: "https://x.test" } });
  });

  it("keeps plain prose and unknown tools as text", () => {
    expect(parseHermesAction("The page lists 30 stories.")).toEqual({ kind: "text", text: "The page lists 30 stories." });
    const unknown = 'Trying {"tool":"rm_rf","input":{}}';
    expect(parseHermesAction(unknown)).toEqual({ kind: "text", text: unknown });
  });
});

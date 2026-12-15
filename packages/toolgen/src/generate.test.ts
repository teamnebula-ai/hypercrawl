import { describe, it, expect } from "vitest";
import { generateTemplate, type LlmClient } from "./index.js";

const cannedTools = JSON.stringify({
  tools: [{
    name: "reddit_extract_posts",
    description: "Extract posts.",
    inputSchema: { type: "object", properties: {}, required: [] },
    _ghost_meta: {
      domain: "www.reddit.com", url_pattern: "www.reddit.com/r/{slug}/",
      type: "extract", version: 1, generated_at: "2026-02-23T00:00:00.000Z",
      selectors: { title: { primary: { method: "by_context", selector: "h3", confidence: 0.9 }, fallbacks: [] } },
    },
  }],
});

const fakeLlm = (out: string): LlmClient => ({ complete: async () => out });

describe("generateTemplate", () => {
  it("parses LLM JSON into a valid Template stamped with domain + timestamps", async () => {
    const t = await generateTemplate(
      { url: "https://www.reddit.com/r/news/", html: "<main><h3>Post</h3></main>", now: "2026-05-27T00:00:00.000Z" },
      fakeLlm(cannedTools),
    );
    expect(t.domain).toBe("www.reddit.com");
    expect(t.tools[0]!.name).toBe("reddit_extract_posts");
    expect(t.created_at).toBe("2026-05-27T00:00:00.000Z");
  });
  it("tolerates a fenced ```json code block", async () => {
    const t = await generateTemplate(
      { url: "https://x.com/", html: "<main><h3>Post</h3></main>" },
      fakeLlm("```json\n" + cannedTools + "\n```"),
    );
    expect(t.tools).toHaveLength(1);
  });
  it("throws on non-JSON LLM output (no silent empty)", async () => {
    await expect(
      generateTemplate({ url: "https://x.com/", html: "<p>x</p>" }, fakeLlm("sorry I cannot")),
    ).rejects.toThrow();
  });
  it("cancels an in-flight LLM completion when generation is aborted", async () => {
    const controller = new AbortController();
    const llm: LlmClient = {
      complete: async (_prompt, signal) => new Promise<string>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    };

    const pending = generateTemplate(
      { url: "https://x.com/", html: "<main>x</main>", signal: controller.signal },
      llm,
    );
    const reason = new Error("caller disconnected");
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });
  it("tolerates a COMPACT single-line ```json fence (no newline — small/quantized models)", async () => {
    // A model that emits its whole reply on one line: ```json{...}``` with no
    // newline anywhere. The line-anchored multi-line regex can't match it, so the
    // old code returned the string WITH fences and JSON.parse threw, losing the
    // whole generation (the F6 failure #115 fixed in the Hermes parser).
    const t = await generateTemplate(
      { url: "https://x.com/", html: "<main><h3>Post</h3></main>" },
      fakeLlm("```json" + cannedTools + "```"),
    );
    expect(t.tools).toHaveLength(1);
  });
  it("tolerates a compact single-line ``` fence with no language tag", async () => {
    const t = await generateTemplate(
      { url: "https://x.com/", html: "<main><h3>Post</h3></main>" },
      fakeLlm("```" + cannedTools + "```"),
    );
    expect(t.tools).toHaveLength(1);
  });
  it("does not truncate a fenced payload that itself contains inline ``` (nested fences)", async () => {
    // A field value the LLM copied from the page (e.g. a code sample) carries an
    // inline ```-fence. The old first-closing-fence regex stopped at that inner
    // ``` and truncated the JSON mid-parse; the closing fence is line-anchored now.
    const withInlineFence = JSON.stringify({
      tools: [{
        name: "docs_extract",
        description: "Extract. Example: ```js\\nconst x = 1;\\n```",
        inputSchema: { type: "object", properties: {}, required: [] },
        _ghost_meta: {
          domain: "docs.example.com", url_pattern: "docs.example.com/{slug}/",
          type: "extract", version: 1, generated_at: "2026-02-23T00:00:00.000Z",
          selectors: { title: { primary: { method: "by_context", selector: "h1", confidence: 0.9 }, fallbacks: [] } },
        },
      }],
    });
    const t = await generateTemplate(
      { url: "https://docs.example.com/guide/", html: "<main><h1>Guide</h1></main>" },
      fakeLlm("```json\n" + withInlineFence + "\n```"),
    );
    expect(t.tools).toHaveLength(1);
    expect(t.tools[0]!.description).toContain("```js");
  });

  it("recovers complete tools from a truncated LLM JSON payload", async () => {
    // Hosted generate_public often dies mid-token after the first tool object
    // ("...\"inp"). Keep every fully-formed tool instead of discarding the run.
    const complete = JSON.stringify(JSON.parse(cannedTools).tools[0]);
    const truncated = `{"tools":[${complete},{"name":"half","description":"cut","inp`;
    expect(() => JSON.parse(truncated)).toThrow();
    const t = await generateTemplate(
      { url: "https://www.reddit.com/r/news/", html: "<main><h3>Post</h3></main>", now: "2026-05-27T00:00:00.000Z" },
      fakeLlm(truncated),
    );
    expect(t.tools).toHaveLength(1);
    expect(t.tools[0]!.name).toBe("reddit_extract_posts");
  });

  it("still throws when truncation leaves no complete tool object", async () => {
    await expect(
      generateTemplate(
        { url: "https://x.com/", html: "<p>x</p>" },
        fakeLlm('{"tools":[{"name":"extract_hn","description":"Extract","inp'),
      ),
    ).rejects.toThrow(/valid JSON/);
  });
});

describe("generateTemplate model spend (R5 daily ledger)", () => {
  it("reports every completion's USD cost through onUsdCost when the client meters usage", async () => {
    const costs: number[] = [];
    const llm: LlmClient = {
      complete: async () => { throw new Error("metered clients are called through completeWithUsage"); },
      completeWithUsage: async () => ({ text: cannedTools, usdCost: 0.021 }),
    };
    const t = await generateTemplate(
      { url: "https://www.reddit.com/r/news/", html: "<main><h3>Post</h3></main>", onUsdCost: (usd) => costs.push(usd) },
      llm,
    );
    expect(t.tools).toHaveLength(1);
    expect(costs).toEqual([0.021]);
  });

  it("an unmetered client reports nothing (and still works)", async () => {
    const costs: number[] = [];
    await generateTemplate(
      { url: "https://www.reddit.com/r/news/", html: "<main><h3>Post</h3></main>", onUsdCost: (usd) => costs.push(usd) },
      fakeLlm(cannedTools),
    );
    expect(costs).toEqual([]);
  });
});

describe("generateTemplate: structure fingerprint", () => {
  it("stamps each selector tool with the structure of the page it was generated from", async () => {
    const t = await generateTemplate(
      { url: "https://www.reddit.com/r/news/", html: "<main><h3>Post</h3></main>", now: "2026-05-27T00:00:00.000Z" },
      fakeLlm(cannedTools),
    );
    const meta = t.tools[0]!._ghost_meta as { structure?: { v: number; root: string } };
    expect(meta.structure?.v).toBe(1);
    expect(typeof meta.structure?.root).toBe("string");
  });
});

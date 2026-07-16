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
      { url: "https://x.com/", html: "<main>x</main>" },
      fakeLlm("```json\n" + cannedTools + "\n```"),
    );
    expect(t.tools).toHaveLength(1);
  });
  it("throws on non-JSON LLM output (no silent empty)", async () => {
    await expect(
      generateTemplate({ url: "https://x.com/", html: "<p>x</p>" }, fakeLlm("sorry I cannot")),
    ).rejects.toThrow();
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
      { url: "https://docs.example.com/guide/", html: "<main>x</main>" },
      fakeLlm("```json\n" + withInlineFence + "\n```"),
    );
    expect(t.tools).toHaveLength(1);
    expect(t.tools[0]!.description).toContain("```js");
  });
});

import Anthropic from "@anthropic-ai/sdk";
import type { LlmClient } from "./generate.js";

export function createAnthropicClient(apiKey: string, model = "claude-sonnet-4-6"): LlmClient {
  const client = new Anthropic({ apiKey });
  return {
    async complete(prompt: string, signal?: AbortSignal): Promise<string> {
      const res = await client.messages.create({
        model,
        max_tokens: 4096,
        messages: [{ role: "user", content: prompt }],
      }, signal ? { signal } : undefined);
      return res.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("");
    },
  };
}

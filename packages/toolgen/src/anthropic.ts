import Anthropic from "@anthropic-ai/sdk";
import type { LlmClient } from "./generate.js";

/** Default Sonnet list price, the same the DOM agent bills by. */
const INPUT_USD_PER_MTOK = 3;
const OUTPUT_USD_PER_MTOK = 15;

/** USD for one response's token usage. */
export function anthropicUsdCost(usage: { input_tokens?: number | null; output_tokens?: number | null } | undefined): number {
  if (!usage) return 0;
  return ((usage.input_tokens ?? 0) / 1_000_000) * INPUT_USD_PER_MTOK + ((usage.output_tokens ?? 0) / 1_000_000) * OUTPUT_USD_PER_MTOK;
}

export function createAnthropicClient(apiKey: string, model = "claude-sonnet-4-6"): LlmClient {
  const client = new Anthropic({ apiKey });
  const completeWithUsage = async (prompt: string, signal?: AbortSignal): Promise<{ text: string; usdCost: number }> => {
    const res = await client.messages.create({
      model,
      max_tokens: 4096,
      messages: [{ role: "user", content: prompt }],
    }, signal ? { signal } : undefined);
    const text = res.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");
    return { text, usdCost: anthropicUsdCost(res.usage) };
  };
  return {
    completeWithUsage,
    async complete(prompt: string, signal?: AbortSignal): Promise<string> {
      return (await completeWithUsage(prompt, signal)).text;
    },
  };
}

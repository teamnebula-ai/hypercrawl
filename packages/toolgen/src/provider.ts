/**
 * @hypercrawl/toolgen — provider.ts.
 *
 * resolveToolgenClient picks the LlmClient backing template generation from env,
 * defaulting to Anthropic so nothing regresses. Hermes (or "auto") is chosen only
 * when HERMES_LLM_URL is set; an unknown provider value is treated as "anthropic"
 * (mirrors shared/config's pickProvider guard). Returns undefined when no backend
 * is configured, so the "generate only when a client exists" contract is kept.
 */

import type { LlmClient } from "./generate.js";
import { createAnthropicClient } from "./anthropic.js";
import { createHermesClient } from "./hermes.js";
import { createClaudeCliClient, createFailoverLlmClient } from "./chain.js";

type Env = Record<string, string | undefined>;

export function resolveToolgenClient(env: Env): LlmClient | undefined {
  const raw = env.HYPERCRAWL_LLM_PROVIDER;
  // Unknown values (a typo, "claude", "") fall back to the documented default.
  const provider = raw === "hermes" || raw === "auto" ? raw : "anthropic";

  if ((provider === "hermes" || provider === "auto") && env.HERMES_LLM_URL) {
    const primary = createHermesClient({
      baseUrl: env.HERMES_LLM_URL,
      token: env.HERMES_LLM_TOKEN,
      model: env.HERMES_LLM_MODEL,
      apiShape: env.HERMES_LLM_API === "openai" ? "openai" : "native",
    });
    if (provider === "hermes") return primary;

    // auto matches the DOM agent's client-side shape exactly: the shim chain
    // is the primary (the shim ITSELF cascades Codex -> its Claude -> the next
    // shim via NEB_LLM_NEXT_URL forwarding), and the local Claude CLI is the
    // single client-side fallback -- the leg for the shim being unreachable.
    return createFailoverLlmClient({
      primary,
      fallback: createClaudeCliClient(),
      onFailover: (e) =>
        console.error(`[toolgen] primary Hermes leg (shim chain) failed, falling back to the local Claude CLI: ${e instanceof Error ? e.message : String(e)}`),
    });
  }
  if (env.ANTHROPIC_API_KEY) {
    return createAnthropicClient(env.ANTHROPIC_API_KEY);
  }
  return undefined;
}

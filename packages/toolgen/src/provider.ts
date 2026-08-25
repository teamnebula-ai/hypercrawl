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

type Env = Record<string, string | undefined>;

export function resolveToolgenClient(env: Env): LlmClient | undefined {
  const raw = env.HYPERCRAWL_LLM_PROVIDER;
  // Unknown values (a typo, "claude", "") fall back to the documented default.
  const provider = raw === "hermes" || raw === "auto" ? raw : "anthropic";

  if ((provider === "hermes" || provider === "auto") && env.HERMES_LLM_URL) {
    return createHermesClient({
      baseUrl: env.HERMES_LLM_URL,
      token: env.HERMES_LLM_TOKEN,
      model: env.HERMES_LLM_MODEL,
      apiShape: env.HERMES_LLM_API === "openai" ? "openai" : "native",
    });
  }
  if (env.ANTHROPIC_API_KEY) {
    return createAnthropicClient(env.ANTHROPIC_API_KEY);
  }
  return undefined;
}

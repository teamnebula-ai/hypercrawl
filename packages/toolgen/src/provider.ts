/**
 * @hypercrawl/toolgen — provider.ts.
 *
 * resolveToolgenClient picks the LlmClient backing template generation from env,
 * defaulting to Anthropic so nothing regresses. Hermes (or "auto") is chosen only
 * when HERMES_LLM_URL is set; an unknown provider value is treated as "anthropic"
 * (mirrors shared/config's pickProvider guard). Returns undefined when no backend
 * is configured, so the "generate only when a client exists" contract is kept.
 */

import type { CursorAsk } from "@hypercrawl/shared";
import type { LlmClient } from "./generate.js";
import { createAnthropicClient } from "./anthropic.js";
import { createHermesClient } from "./hermes.js";
import { createFailoverLlmClient } from "./chain.js";
import { createCursorClient } from "./cursor.js";

type Env = Record<string, string | undefined>;

export interface ResolveToolgenDeps {
  ask?: CursorAsk;
}

export function resolveToolgenClient(env: Env, deps?: ResolveToolgenDeps): LlmClient | undefined {
  const raw = env.HYPERCRAWL_LLM_PROVIDER;
  // Unknown values (a typo, "claude", "") fall back to the documented default.
  // Exact "cursor" is the only value that spawns the local agent.
  const provider = raw === "hermes" || raw === "auto" || raw === "cursor" ? raw : "anthropic";
  const cursor = () => createCursorClient(env, deps?.ask);

  if (provider === "cursor") return cursor();

  if ((provider === "hermes" || provider === "auto") && env.HERMES_LLM_URL) {
    const primary = createHermesClient({
      baseUrl: env.HERMES_LLM_URL,
      token: env.HERMES_LLM_TOKEN,
      model: env.HERMES_LLM_MODEL,
      apiShape: env.HERMES_LLM_API === "openai" ? "openai" : "native",
    });
    if (provider === "hermes") return primary;

    // auto matches the DOM agent: the shim is primary, and the local Cursor
    // ask client runs when that shim cannot be reached.
    return createFailoverLlmClient({
      primary,
      fallback: cursor(),
      onFailover: (e) =>
        console.error(`[toolgen] primary Hermes leg failed, falling back to the local Cursor agent: ${e instanceof Error ? e.message : String(e)}`),
    });
  }
  if (env.ANTHROPIC_API_KEY) {
    return createAnthropicClient(env.ANTHROPIC_API_KEY);
  }
  return undefined;
}

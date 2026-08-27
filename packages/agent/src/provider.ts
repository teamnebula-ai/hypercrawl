/**
 * @hypercrawl/agent — provider.ts.
 *
 * resolveAgentModel picks the AgentModel driving the autonomous DOM loop from env,
 * defaulting to Anthropic so nothing regresses. Hermes (or "auto") is chosen only
 * when HERMES_LLM_URL is set; an unknown provider value is treated as "anthropic"
 * (mirrors shared/config's pickProvider guard). Unlike the toolgen resolver this
 * always returns a model — the Anthropic path passes apiKey through even when
 * undefined, matching the prior defaultRunAgent behavior.
 *
 * NOTE: this covers the DOM agent seam only. The vision driver stays on Anthropic
 * and is intentionally NOT routed here.
 */

import type { AgentModel } from "./types.js";
import { createAnthropicAgentModel } from "./model.js";
import { createHermesAgentModel } from "./model-hermes.js";

type Env = Record<string, string | undefined>;

export function resolveAgentModel(env: Env): AgentModel {
  const raw = env.HYPERCRAWL_LLM_PROVIDER;
  // Unknown values (a typo, "claude", "") fall back to the documented default.
  const provider = raw === "hermes" || raw === "auto" ? raw : "anthropic";

  if ((provider === "hermes" || provider === "auto") && env.HERMES_LLM_URL) {
    return createHermesAgentModel({
      baseUrl: env.HERMES_LLM_URL,
      token: env.HERMES_LLM_TOKEN,
      model: env.HERMES_LLM_MODEL,
    });
  }
  return createAnthropicAgentModel({ apiKey: env.ANTHROPIC_API_KEY });
}

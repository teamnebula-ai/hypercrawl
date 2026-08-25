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

export function resolveAgentModel(env: Env, modelId?: string): AgentModel {
  const raw = env.HYPERCRAWL_LLM_PROVIDER;
  // Unknown values (a typo, "claude", "") fall back to the documented default.
  const provider = raw === "hermes" || raw === "auto" ? raw : "anthropic";

  if ((provider === "hermes" || provider === "auto") && env.HERMES_LLM_URL) {
    return createHermesAgentModel({
      baseUrl: env.HERMES_LLM_URL,
      token: env.HERMES_LLM_TOKEN,
      // An explicit --model wins over HERMES_LLM_MODEL, matching the Anthropic
      // path where the flag has always overridden the default.
      model: modelId ?? env.HERMES_LLM_MODEL,
      // HERMES_LLM_API=openai for a Hermes that only serves the
      // OpenAI-compatible API, as R2H OS's does. Anything else keeps the
      // native /llm/generate shape.
      apiShape: env.HERMES_LLM_API === "openai" ? "openai" : "native",
    });
  }
  return createAnthropicAgentModel({
    apiKey: env.ANTHROPIC_API_KEY,
    ...(modelId ? { model: modelId } : {}),
  });
}

/**
 * True when the vision driver should run on Hermes rather than Anthropic's
 * Computer Use.
 *
 * Same rule as the DOM seam, plus one asymmetry worth stating: the DOM path
 * defaults to Anthropic and falls back to Hermes only when asked. Vision cannot
 * default that way for an install with no Anthropic key, because Computer Use
 * simply is not available to it — so an explicitly Hermes-configured install
 * gets the Hermes vision loop, and everyone else keeps the stronger Anthropic
 * one unchanged.
 */
export function useHermesVision(env: Env): boolean {
  const raw = env.HYPERCRAWL_LLM_PROVIDER;
  return (raw === "hermes" || raw === "auto") && Boolean(env.HERMES_LLM_URL);
}

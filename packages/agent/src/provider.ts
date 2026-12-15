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
 * The two Hermes values differ ONLY in what happens when Hermes is down:
 *
 *   hermes -> Hermes, strictly. A failure fails the tier. Unchanged behavior.
 *   auto   -> Hermes primary, local Cursor ask fallback. The remote ladder
 *             lives inside the shim via NEB_LLM_NEXT_URL forwarding. The
 *             client keeps the leg for a shim that cannot be reached at all.
 *   cursor -> local `agent -p --mode ask`. A typo stays on Anthropic.
 *
 * Before this split, "auto" was a silent synonym for "hermes": it named a
 * resilience the code did not implement, so a decommissioned HERMES_LLM_URL took
 * the whole DOM-agent tier down with no fallback. "auto" now means what it reads
 * like, and anyone wanting the strict single-backend behavior asks for it by
 * name.
 *
 * NOTE: this covers the DOM agent seam only. The vision driver stays on Anthropic
 * and is intentionally NOT routed here.
 */

import type { CursorAsk } from "@hypercrawl/shared";
import type { AgentModel } from "./types.js";
import { createAnthropicAgentModel } from "./model.js";
import { createHermesAgentModel } from "./model-hermes.js";
import { createFailoverAgentModel } from "./model-failover.js";
import { createCursorAgentModel } from "./model-cursor.js";

type Env = Record<string, string | undefined>;

export interface ResolveAgentDeps {
  ask?: CursorAsk;
}

export function resolveAgentModel(env: Env, modelId?: string, deps?: ResolveAgentDeps): AgentModel {
  const raw = env.HYPERCRAWL_LLM_PROVIDER;
  // Unknown values (a typo, "claude", "") fall back to the documented default.
  // Exact "cursor" is the only value that spawns the local agent.
  const provider = raw === "hermes" || raw === "auto" || raw === "cursor" ? raw : "anthropic";
  const cursor = () => createCursorAgentModel({
    env,
    ...(modelId ? { model: modelId } : {}),
    ...(deps?.ask ? { ask: deps.ask } : {}),
  });
  if (provider === "cursor") return cursor();

  if ((provider === "hermes" || provider === "auto") && env.HERMES_LLM_URL) {
    const hermes = createHermesAgentModel({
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
    if (provider === "hermes") return hermes;

    // One client-side fallback. The shim owns the remote ladder. This leg runs
    // when that shim cannot be reached. Auth is checked on the first step.
    return createFailoverAgentModel({
      primary: hermes,
      fallback: cursor(),
      onFailover: (error) => {
        console.error(
          `[hypercrawl] primary Hermes leg failed, falling back to the local Cursor agent: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      },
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

/**
 * Why the DOM agent cannot get a model from this environment, or undefined when it can.
 * Checked before a browser opens: without it the agent loads the page and only then fails on
 * its first model call, minutes of browser time for a rung that could never answer. Hermes
 * and Cursor bring their own credentials and are not judged here.
 */
export function agentModelUnavailable(env: Env): string | undefined {
  const raw = env.HYPERCRAWL_LLM_PROVIDER;
  if (raw === "cursor") return undefined;
  if ((raw === "hermes" || raw === "auto") && env.HERMES_LLM_URL) return undefined;
  if (env.ANTHROPIC_API_KEY) return undefined;
  return "DOM agent: ANTHROPIC_API_KEY is required (or set HYPERCRAWL_LLM_PROVIDER=hermes with HERMES_LLM_URL, or cursor)";
}

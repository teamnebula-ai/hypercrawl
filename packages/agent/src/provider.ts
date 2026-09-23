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
 *   auto   -> Hermes primary, local Claude Code CLI fallback. The REMOTE
 *             ladder (Codex -> Claude -> next shim) lives inside the shim
 *             itself via NEB_LLM_NEXT_URL forwarding, so one POST already
 *             carries every remote leg; the client keeps only the leg that
 *             cannot live server-side — the local CLI, for when the shim is
 *             unreachable at all. (model-claude-cli.ts explains why that leg
 *             is the CLI and not the raw Anthropic API.)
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

import type { AgentModel } from "./types.js";
import { createAnthropicAgentModel } from "./model.js";
import { createHermesAgentModel } from "./model-hermes.js";
import { createFailoverAgentModel } from "./model-failover.js";
import { createClaudeCliAgentModel } from "./model-claude-cli.js";

type Env = Record<string, string | undefined>;

export function resolveAgentModel(env: Env, modelId?: string): AgentModel {
  const raw = env.HYPERCRAWL_LLM_PROVIDER;
  // Unknown values (a typo, "claude", "") fall back to the documented default.
  const provider = raw === "hermes" || raw === "auto" ? raw : "anthropic";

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

    // Deliberately ONE client-side fallback (Shawn, 2026-08-27): the chain
    // lives in the SHIM, not here. The primary shim itself cascades
    // Codex -> its local Claude -> the next shim (NEB_LLM_NEXT_URL forwarding,
    // see deploy/neb-llm-shim/), so one POST already carries the whole remote
    // ladder. The only leg that cannot live in the shim is the one for the
    // shim being unreachable at all — the local Claude CLI below.
    const chain: AgentModel = createClaudeCliAgentModel();

    return createFailoverAgentModel({
      primary: hermes,
      // The chain built above: [second shim ->] local Claude CLI. The CLI leg
      // (not the raw Messages API) is deliberate: a CLAUDE_CODE_OAUTH_TOKEN
      // (sk-ant-oat01-...) authenticates the CLI but 401s against the raw API,
      // so a host with a working Claude Code login (this one) has no way to
      // back createAnthropicAgentModel without ALSO holding a separate
      // sk-ant-api03-... key -- see model-claude-cli.ts. If this ever needs to
      // run on a host without that login, ANTHROPIC_API_KEY +
      // createAnthropicAgentModel is the fallback-of-the-fallback to restore.
      fallback: chain,
      onFailover: (error) => {
        // stderr, not a thrown error: the run continues on the fallback. Without
        // this line a Hermes outage is invisible — the agent keeps working and
        // nobody learns the primary is gone until the fallback also breaks.
        console.error(
          `[hypercrawl] primary Hermes leg (shim chain) failed, falling back to the local Claude CLI: ${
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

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
 *   auto   -> Hermes primary; then the local Claude Code CLI; then, when
 *             HERMES_LLM_FALLBACK_URL is set, the Claude-only src-llm-shim on
 *             screddy-consult as the LAST leg — the universal 2nd backup.
 *             Nested failover models, each with its own latch (see
 *             model-failover.ts; model-claude-cli.ts explains why the CLI leg
 *             is the CLI and not the raw Anthropic API).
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

export function resolveAgentModel(env: Env): AgentModel {
  const raw = env.HYPERCRAWL_LLM_PROVIDER;
  // Unknown values (a typo, "claude", "") fall back to the documented default.
  const provider = raw === "hermes" || raw === "auto" ? raw : "anthropic";

  if ((provider === "hermes" || provider === "auto") && env.HERMES_LLM_URL) {
    const hermes = createHermesAgentModel({
      baseUrl: env.HERMES_LLM_URL,
      token: env.HERMES_LLM_TOKEN,
      model: env.HERMES_LLM_MODEL,
    });
    if (provider === "hermes") return hermes;

    // Fallback order (Shawn, 2026-08-27): local Claude CLI FIRST, remote SRC
    // shim LAST. The CLI is a same-box subprocess — the cheapest, fastest leg
    // to try, and it survives the network dying. The SRC shim
    // (HERMES_LLM_FALLBACK_URL) is the universal 2nd backup across every LLM
    // path: a different host, provider (Hostinger vs GCP), and credential
    // path, so it survives everything short of Anthropic itself being down.
    let chain: AgentModel = createClaudeCliAgentModel();
    if (env.HERMES_LLM_FALLBACK_URL) {
      const last = createHermesAgentModel({
        baseUrl: env.HERMES_LLM_FALLBACK_URL,
        token: env.HERMES_LLM_FALLBACK_TOKEN,
        model: env.HERMES_LLM_FALLBACK_MODEL,
      });
      chain = createFailoverAgentModel({
        primary: chain,
        fallback: last,
        onFailover: (error) => {
          console.error(
            `[hypercrawl] local Claude CLI leg failed, falling back to the remote SRC shim (HERMES_LLM_FALLBACK_URL): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        },
      });
    }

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
          `[hypercrawl] primary Hermes leg failed, falling back${
            env.HERMES_LLM_FALLBACK_URL ? " (local Claude CLI, then remote SRC shim)" : " to the local Claude CLI"
          }: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    });
  }
  return createAnthropicAgentModel({ apiKey: env.ANTHROPIC_API_KEY });
}

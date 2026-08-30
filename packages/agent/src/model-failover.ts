/**
 * @hypercrawl/agent — model-failover.ts.
 *
 * Wraps a primary AgentModel with a fallback, so a dead LLM backend degrades to
 * a working one instead of failing the whole DOM-agent tier.
 *
 * This exists because the failure it prevents actually happened: HERMES_LLM_URL
 * pointed at a decommissioned host whose DNS stopped resolving, and because
 * resolveAgentModel picks ONE model at resolve time, every acquire() that
 * reached tier 3 spent ~25s timing out and then reported the tier as a plain
 * error. The ladder kept climbing, so callers saw boilerplate rather than an
 * outage, and it went unnoticed for days.
 *
 * Two deliberate choices:
 *
 *  - **Latch.** After the primary throws once, this model stops calling it for
 *    the rest of its lifetime. A multi-step agent run would otherwise pay the
 *    primary's timeout on EVERY step — 25s x maxSteps of pure latency for a
 *    backend already known to be down. The latch resets only by constructing a
 *    new model, which happens per resolve, so a recovered primary is picked up
 *    on the next run rather than being written off permanently.
 *
 *  - **Fail over on any throw.** Distinguishing "backend is down" from "model
 *    legitimately errored" is not reliably possible at this seam, and the cost
 *    is asymmetric: a needless failover costs one extra call on a healthy
 *    fallback, while a missed failover costs the entire tier. If the fallback
 *    also throws, the PRIMARY's error is rethrown — it is the one that explains
 *    why failover happened at all, and burying it behind a fallback error is
 *    what makes this class of outage hard to diagnose.
 */

import type { AgentModel, AgentMessage, AssistantTurn, ToolSpec } from "./types.js";

export interface FailoverModelConfig {
  primary: AgentModel;
  fallback: AgentModel;
  /** Observability hook, fired once, on the step where the latch engages. */
  onFailover?: (error: unknown) => void;
}

export function createFailoverAgentModel(cfg: FailoverModelConfig): AgentModel {
  const { primary, fallback, onFailover } = cfg;
  let primaryDown = false;

  return {
    async step(messages: AgentMessage[], tools: ToolSpec[]): Promise<AssistantTurn> {
      if (primaryDown) return fallback.step(messages, tools);

      try {
        return await primary.step(messages, tools);
      } catch (primaryError) {
        primaryDown = true;
        onFailover?.(primaryError);
        try {
          return await fallback.step(messages, tools);
        } catch {
          // Surface the PRIMARY error: it is the actionable one. The fallback
          // error is almost always a second symptom of the same misconfiguration
          // (both credentials unset, both hosts unreachable), and reporting it
          // instead hides which backend the operator was actually trying to use.
          throw primaryError;
        }
      }
    },
  };
}

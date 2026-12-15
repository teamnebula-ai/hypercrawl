/**
 * @hypercrawl/toolgen — chain.ts.
 *
 * Failover for template generation, the same latch the DOM agent uses
 * (provider.ts in @hypercrawl/agent). Toolgen is text-only, so every leg speaks
 * plain complete(prompt) -> string; no protocol translation is needed.
 *
 * The latch mirrors model-failover.ts for the same reason: template generation
 * can issue several completions per site, and re-paying a dead leg's timeout
 * on each would turn one outage into minutes of dead air.
 */

import type { LlmClient } from "./generate.js";

export function createFailoverLlmClient(cfg: {
  primary: LlmClient;
  fallback: LlmClient;
  onFailover?: (error: unknown) => void;
}): LlmClient {
  let primaryDown = false;
  return {
    async complete(prompt: string, signal?: AbortSignal): Promise<string> {
      if (primaryDown) return cfg.fallback.complete(prompt, signal);
      try {
        return await cfg.primary.complete(prompt, signal);
      } catch (primaryError) {
        primaryDown = true;
        cfg.onFailover?.(primaryError);
        try {
          return await cfg.fallback.complete(prompt, signal);
        } catch {
          // The PRIMARY error names the backend the operator configured.
          throw primaryError;
        }
      }
    },
  };
}

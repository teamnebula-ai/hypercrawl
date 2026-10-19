/**
 * @hypercrawl/toolgen — chain.ts.
 *
 * Failover pieces that give template generation the SAME three-leg ladder as
 * the DOM agent (provider.ts in @hypercrawl/agent): primary shim -> local
 * Claude CLI -> remote SRC shim. Toolgen is text-only, so every leg speaks
 * plain complete(prompt) -> string; no protocol translation is needed.
 *
 * The latch mirrors model-failover.ts for the same reason: template generation
 * can issue several completions per site, and re-paying a dead leg's timeout
 * on each would turn one outage into minutes of dead air.
 */

import { execFile } from "node:child_process";
import type { LlmClient } from "./generate.js";

/** Injectable exec seam for tests. */
export type CliExec = (prompt: string, signal?: AbortSignal) => Promise<string>;

export function createClaudeCliClient(opts: {
  bin?: string;
  model?: string;
  timeoutMs?: number;
  exec?: CliExec;
} = {}): LlmClient {
  const exec: CliExec =
    opts.exec ??
    ((prompt, signal) =>
      new Promise<string>((resolve, reject) => {
        execFile(
          opts.bin ?? "claude",
          ["-p", prompt, "--model", opts.model ?? "claude-sonnet-5"],
          {
            timeout: opts.timeoutMs ?? 120_000,
            maxBuffer: 4 * 1024 * 1024,
            ...(signal ? { signal } : {}),
          },
          (err, stdout, stderr) => {
            if (err) {
              const tail = (stderr || stdout || "").trim().slice(-400);
              reject(new Error(`claude CLI (toolgen) failed: ${err.message}${tail ? ` (${tail})` : ""}`));
              return;
            }
            const out = stdout.trim();
            if (!out) {
              reject(new Error("claude CLI (toolgen) returned empty output"));
              return;
            }
            resolve(out);
          },
        );
      }));
  return { complete: (prompt, signal) => signal ? exec(prompt, signal) : exec(prompt) };
}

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

/**
 * @hypercrawl/agent — guard.ts.
 *
 * Pure-policy enforcer. createGuard(config) returns a Guard whose check() decides
 * whether a single tool call is permitted given current run state. Enforces
 * allowActions, allowDomains (resolve target host for navigate; default-deny
 * off-list), maxSteps, maxUsd, and wall-clock. NO I/O.
 */

import type { Guard, GuardConfig, GuardDecision, GuardState, ToolCall } from "./types.js";

const ALLOW: GuardDecision = { allow: true };

function deny(reason: string): GuardDecision {
  return { allow: false, reason };
}

/**
 * Extract the hostname from a navigate tool call's input. Returns null when the
 * input is malformed or the URL is unparseable (caller default-denies).
 */
function navigateHost(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  const url = (input as { url?: unknown }).url;
  if (typeof url !== "string") return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * Stateless decision helper (the pure core of Guard.check). Exposed for direct
 * unit testing without constructing a Guard. Returns allow/deny+reason.
 *
 * Order: caps first (cheap, run-wide), then action allowlist, then per-navigate
 * domain allowlist (default-deny off-list / unparseable).
 */
export function check(
  toolCall: ToolCall,
  state: GuardState,
  config: GuardConfig,
): GuardDecision {
  // Wall-clock budget.
  if (state.now - state.startedAtMs > config.timeoutMs) {
    return deny(
      `wall-clock timeout exceeded (${state.now - state.startedAtMs}ms > ${config.timeoutMs}ms)`,
    );
  }

  // Step cap.
  if (state.steps >= config.maxSteps) {
    return deny(`max steps reached (${state.steps} >= ${config.maxSteps})`);
  }

  // Cost cap.
  if (state.usdSpent >= config.maxUsd) {
    return deny(`max USD budget reached ($${state.usdSpent} >= $${config.maxUsd})`);
  }

  // Action allowlist.
  if (!config.allowActions.includes(toolCall.name)) {
    return deny(`action "${toolCall.name}" is not on the allowlist`);
  }

  // Domain allowlist — only meaningful for navigate (the only tool that changes host).
  if (toolCall.name === "navigate") {
    const host = navigateHost(toolCall.input);
    if (host === null) {
      return deny("navigate target URL is missing or unparseable");
    }
    if (!config.allowDomains.includes(host)) {
      return deny(`domain "${host}" is not on the allowlist`);
    }
  }

  return ALLOW;
}

/** Build a pure-policy Guard from a GuardConfig. */
export function createGuard(config: GuardConfig): Guard {
  return {
    check(toolCall: ToolCall, state: GuardState): GuardDecision {
      return check(toolCall, state, config);
    },
  };
}

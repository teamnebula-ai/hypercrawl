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
 * Tools whose input carries a target URL that triggers a navigation, so the
 * domain allowlist must apply. `open_tab` loads its optional `url` immediately
 * (driver.openTab → page.goto), so gating only `navigate` left a trivial bypass:
 * open the off-list page in a new tab instead of navigating the current one.
 */
const NAVIGATING_TOOLS = new Set<string>(["navigate", "open_tab"]);

interface TargetUrl {
  /** Whether a `url` field is present at all (absent ⇒ e.g. a blank open_tab). */
  present: boolean;
  /** Parsed hostname, or null when the present url is malformed/unparseable. */
  host: string | null;
}

/**
 * Strip a leading `www.` so the allowlist treats `www.example.com` and
 * `example.com` as the same site. Only the conventional `www.` alias is removed
 * (not `www2.`), matching every other host comparison in the repo
 * (waterfall.splitUrl / mcp-server.hostOfApi / specialists). The production
 * agent path now passes the start URL's raw hostname straight through (no
 * www-stripping — that's the session store's job via its candidate walk), so
 * this normalization is what keeps a same-site nav to the www variant from
 * being over-denied.
 */
function stripWww(host: string): string {
  return host.replace(/^www\./, "");
}

/** True when `host` matches an allowlist entry, comparing both sides www-insensitively. */
function hostAllowed(host: string, allowDomains: string[]): boolean {
  const normalized = stripWww(host);
  return allowDomains.some((d) => stripWww(d) === normalized);
}

/**
 * Inspect a tool call's `url` input. Distinguishes "no url field" (open_tab may
 * legitimately open a blank tab) from "url present but unparseable" (default-deny)
 * — navigateHost previously collapsed both to null.
 */
function targetUrl(input: unknown): TargetUrl {
  if (typeof input !== "object" || input === null) return { present: false, host: null };
  const url = (input as { url?: unknown }).url;
  if (url === undefined) return { present: false, host: null };
  if (typeof url !== "string") return { present: true, host: null };
  try {
    return { present: true, host: new URL(url).hostname };
  } catch {
    return { present: true, host: null };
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

  // Domain allowlist — applies to every tool that can navigate to a host
  // (navigate AND open_tab; see NAVIGATING_TOOLS).
  if (NAVIGATING_TOOLS.has(toolCall.name)) {
    const { present, host } = targetUrl(toolCall.input);
    if (!present) {
      // navigate must carry a url; open_tab without one opens a blank tab and
      // performs no navigation (any later navigate is gated when it happens).
      if (toolCall.name === "navigate") {
        return deny("navigate target URL is missing or unparseable");
      }
    } else if (host === null) {
      return deny(`${toolCall.name} target URL is missing or unparseable`);
    } else if (!hostAllowed(host, config.allowDomains)) {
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

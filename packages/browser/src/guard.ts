/**
 * @hypercrawl/agent — guard.ts.
 *
 * Pure-policy enforcer. createGuard(config) returns a Guard whose check() decides
 * whether a single tool call is permitted given current run state. Enforces
 * allowActions, allowDomains (resolve target host for navigate; default-deny
 * off-list), maxSteps, maxUsd, and wall-clock. NO I/O.
 *
 * checkLocation(url, config) is the post-action half: the loop calls it with the
 * driver's currentUrl() after every action, because a click (or a server-side
 * redirect after navigate) can land the browser off the allowlist without any
 * navigate call for check() to see.
 *
 * allowDomains entries match exactly (www-insensitive). Subdomains are only
 * allowed through an explicit wildcard: `*.example.com` matches example.com and
 * any subdomain of it at any depth.
 */

import type { Guard, GuardConfig, GuardDecision, GuardState, ToolCall } from "./types.js";
import { ALL_TOOL_TYPES, type ToolType } from "./tools.js";

/**
 * Read-only action set for data/extract intents: the agent may move around the
 * allowed domains and look, but never type, click, press keys or solve
 * captchas (all of which can submit forms or trigger side effects on the
 * user's authenticated session).
 */
export const READ_ONLY_ACTIONS: readonly ToolType[] = [
  "navigate",
  "read_page",
  "scroll",
  "screenshot",
  "finish",
];

/** Run intent, as far as the agent's action allowlist is concerned. */
export type AgentIntent = "data" | "extract" | "interact";

/** Default allowActions for an intent: read-only unless the goal is to interact. */
export function defaultAllowActions(intent: AgentIntent): ToolType[] {
  return intent === "interact" ? [...ALL_TOOL_TYPES] : [...READ_ONLY_ACTIONS];
}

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

/**
 * True when `host` matches an allowlist entry. Plain entries compare exactly
 * (both sides www-insensitively, case-insensitively). `*.example.com` matches
 * example.com itself and any subdomain; a bare `*` is NOT a wildcard.
 */
export function hostAllowed(host: string, allowDomains: string[]): boolean {
  const normalized = stripWww(host.toLowerCase().replace(/\.$/, ""));
  return allowDomains.some((entry) => {
    const d = entry.trim().toLowerCase();
    if (d.startsWith("*.")) {
      const base = d.slice(2);
      if (!base) return false;
      return normalized === base || normalized.endsWith(`.${base}`);
    }
    return stripWww(d) === normalized;
  });
}

/** Non-network schemes a page can sit on without exposing another site's content. */
const NEUTRAL_SCHEMES = new Set(["about:", "chrome-error:"]);

/**
 * Post-action location check: is the browser's current URL still on the
 * allowlist? http(s) hosts go through hostAllowed; about:blank and the browser's
 * own error page are neutral; any other scheme (file:, data:, javascript:, ...)
 * or an unparseable URL is denied.
 */
export function checkLocation(url: string, config: Pick<GuardConfig, "allowDomains">): GuardDecision {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return deny(`current URL "${url}" is unparseable`);
  }
  if (NEUTRAL_SCHEMES.has(parsed.protocol)) return ALLOW;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return deny(`current URL scheme "${parsed.protocol}" is not allowed`);
  }
  if (!hostAllowed(parsed.hostname, config.allowDomains)) {
    return deny(`browser landed on "${parsed.hostname}", which is not on the allowlist`);
  }
  return ALLOW;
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

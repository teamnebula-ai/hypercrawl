/**
 * @hypercrawl/browser — HYPERCRAWL_HUMANIZE=auto: which pacing profile one action gets.
 *
 * Fast (off) is the default, because per-action latency compounds in long-running agents
 * (measured on the loopback fixture: light adds ~0.3 s per click, full ~2 s). The slower
 * profiles are spent where the situation calls for them:
 *
 *  - safe (full): the host is in HYPERCRAWL_HUMANIZE_FULL_HOSTS; or friction (a challenge
 *    page, a 429, a pacing refusal, an action that failed to verify) was seen on this host
 *    in this session; or the page is account-bound AND the host is in
 *    HYPERCRAWL_HUMANIZE_SAFE_HOSTS (config; by default the behaviour-scoring social sites).
 *  - careful (light): an account-bound page on any other host, or a commit action
 *    (submit, post, apply, a confirmed script step) on any host.
 *  - fast (off): everything else — anonymous navigation, reading, clicking, scrolling, typing.
 *
 * `decidePacing` is pure: the same context gives the same answer. Friction memory (sticky per
 * host for the life of a pacer, never de-escalated) lives in the pacer; see `Pacer.noteFriction`.
 */

/** The three profiles; "off" is the unpaced path. */
export type PacingMode = "off" | "light" | "full";

/** User-facing names of the modes. */
export const PACING_MODE_NAMES: Readonly<Record<PacingMode, "fast" | "careful" | "safe">> = {
  off: "fast",
  light: "careful",
  full: "safe",
};

/** Signals that a host is scoring or refusing this session. */
export type FrictionKind = "challenge" | "rate_limit" | "pacing_refused" | "unverified";

export type PacingActionKind = "click" | "type" | "scroll" | "navigate" | "key" | "select" | "upload";

export interface PacingContext {
  /** Lower-cased hostname of the page acted on; "" when unknown. */
  host: string;
  /** The page is bound to an account (an account key or a saved session). */
  accountBound: boolean;
  action: PacingActionKind;
  /** Submit, post, apply, a confirmed script step: something that changes state elsewhere. */
  commit: boolean;
  /** Friction seen on this host in this session (empty when none). */
  friction: readonly FrictionKind[];
  /** HYPERCRAWL_HUMANIZE_FULL_HOSTS. */
  fullHosts: readonly string[];
  /** HYPERCRAWL_HUMANIZE_SAFE_HOSTS. */
  safeHosts: readonly string[];
}

export interface PacingChoice {
  mode: PacingMode;
  reason: string;
}

/** Lower-cased hostname of a URL without a trailing dot; "" when it has none. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}

/** Normalise a host-suffix list: trimmed, lower-cased, no leading dots, no empties. */
export function normalizeHostList(list: readonly string[] | undefined): string[] {
  return (list ?? []).map((h) => h.trim().toLowerCase().replace(/^\.+/, "")).filter(Boolean);
}

/** The listed suffix `host` matches on a label boundary, or undefined. */
export function matchHostSuffix(host: string, suffixes: readonly string[]): string | undefined {
  if (!host) return undefined;
  return suffixes.find((s) => host === s || host.endsWith(`.${s}`));
}

export function decidePacing(ctx: PacingContext): PacingChoice {
  const fullHosts = normalizeHostList(ctx.fullHosts);
  const safeHosts = normalizeHostList(ctx.safeHosts);
  const fullHit = matchHostSuffix(ctx.host, fullHosts);
  if (fullHit) return { mode: "full", reason: `host matches HYPERCRAWL_HUMANIZE_FULL_HOSTS (${fullHit})` };
  if (ctx.friction.length > 0) {
    return { mode: "full", reason: `friction on ${ctx.host || "this host"} this session: ${[...new Set(ctx.friction)].join(", ")}` };
  }
  if (ctx.accountBound) {
    const safeHit = matchHostSuffix(ctx.host, safeHosts);
    if (safeHit) return { mode: "full", reason: `account-bound page on HYPERCRAWL_HUMANIZE_SAFE_HOSTS (${safeHit})` };
    return { mode: "light", reason: "account-bound page" };
  }
  if (ctx.commit) return { mode: "light", reason: `commit action (${ctx.action})` };
  return { mode: "off", reason: `anonymous ${ctx.action}` };
}

/** Words naming a commit control (submit, post, apply ...), matched on a button or link name. */
const COMMIT_NAME =
  /\b(?:submit|post|publish|send|apply|confirm|place order|purchase|buy|pay|checkout|reply|comment|tweet|share|sign up|register)\b/i;

/** Does an element name read like a commit control? A cheap hint, not a guarantee. */
export function looksLikeCommitName(name: string | undefined): boolean {
  return !!name && COMMIT_NAME.test(name);
}

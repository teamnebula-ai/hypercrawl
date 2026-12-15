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
 * `decidePacing` is pure: the same context gives the same answer. Friction memory (per host for
 * the life of a pacer, never de-escalated) lives in the pacer; see `Pacer.noteFriction`.
 *
 * HYPERCRAWL_HUMANIZE_ESCALATION picks what friction does. sticky (the default) is the rule
 * above: the first incident puts the host on safe. stepwise raises the host's floor one level
 * per incident (one: careful, two or more: safe); the policy decision above (FULL_HOSTS,
 * account-bound, SAFE_HOSTS, commit) is the minimum, so a floor never lowers it.
 */

/** The three profiles; "off" is the unpaced path. */
export type PacingMode = "off" | "light" | "full";

/** User-facing names of the modes. */
export const PACING_MODE_NAMES: Readonly<Record<PacingMode, "fast" | "careful" | "safe">> = {
  off: "fast",
  light: "careful",
  full: "safe",
};

/** HYPERCRAWL_HUMANIZE_ESCALATION: what friction on a host does under auto. */
export type EscalationMode = "sticky" | "stepwise";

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
  /**
   * Friction incidents on this host this session (every recorded incident, the same kind
   * again included). Used by stepwise; when absent the distinct kinds stand in for it.
   */
  incidents?: number;
  /** Default sticky. */
  escalation?: EscalationMode;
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
  if (ctx.escalation === "stepwise") return decideStepwise(ctx);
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

const RANK: Readonly<Record<PacingMode, number>> = { off: 0, light: 1, full: 2 };

/** Stepwise: the policy decision without friction, raised to a floor of one level per incident. */
function decideStepwise(ctx: PacingContext): PacingChoice {
  const policy = decidePacing({ ...ctx, friction: [], escalation: "sticky" });
  const incidents = Math.max(ctx.incidents ?? ctx.friction.length, ctx.friction.length > 0 ? 1 : 0);
  if (incidents <= 0) return policy;
  const floor: PacingMode = incidents >= 2 ? "full" : "light";
  if (RANK[policy.mode] >= RANK[floor]) return policy;
  const kinds = [...new Set(ctx.friction)].join(", ");
  return {
    mode: floor,
    reason: `${incidents} friction incident${incidents === 1 ? "" : "s"} on ${ctx.host || "this host"} this session${kinds ? `: ${kinds}` : ""} (stepwise -> ${PACING_MODE_NAMES[floor]})`,
  };
}

/** Words naming a commit control (submit, post, apply ...), matched on a button or link name. */
const COMMIT_NAME =
  /\b(?:submit|post|publish|send|apply|confirm|place order|purchase|buy|pay|checkout|reply|comment|tweet|share|sign up|register)\b/i;

/** Does an element name read like a commit control? A cheap hint, not a guarantee. */
export function looksLikeCommitName(name: string | undefined): boolean {
  return !!name && COMMIT_NAME.test(name);
}

/**
 * Words naming a destructive control. With COMMIT_NAME they make the irreversible-step
 * list the ref-step safety check uses (HYPERCRAWL_SNAPSHOT). Kept out of COMMIT_NAME so
 * pacing decisions for existing callers do not change.
 */
const DESTRUCTIVE_NAME = /\bdelete\b/i;

/** Does a control's name read like an irreversible step (a commit, or a delete)? */
export function looksIrreversibleName(name: string | undefined): boolean {
  return !!name && (COMMIT_NAME.test(name) || DESTRUCTIVE_NAME.test(name));
}

/** Roles whose press commits when their name says so. */
const COMMIT_ROLES = new Set(["button", "link", "menuitem"]);

/**
 * A control name that starts with a commit verb: what the press does, not what it opens.
 * "Post", "Send message", "Pay $24.00", "Yes, delete", "Place your order", "Merge pull request"
 * are; "Start a post", "View post", "Write a comment", "Create post", "Share" are not (the verb
 * is not first, or is not a commit). Leading affirmations ("Yes,", "OK") are skipped.
 */
const COMMIT_VERB =
  /^(?:submit|post|publish|send|reply|comment|tweet|repost|retweet|pay|buy|purchase|place order|place|order now|order|confirm|complete|book|approve|merge|delete|remove|close account|empty trash|unsubscribe|deactivate|transfer|withdraw|donate|apply|sign up|register)\b(.*)$/;
/**
 * Destructive and financial verbs: a control that starts with one commits whatever follows
 * ("Delete my account and all data", "Transfer the full balance"), so neither the object's
 * length nor an article exempts it.
 */
const ALWAYS_VERB = /^(?:delete|remove|close account|empty trash|unsubscribe|deactivate|transfer|withdraw|pay|donate|purchase|buy|order|order now|place order)$/;
/** On a link, only these verbs commit when followed by an object ("Delete account"); a link otherwise navigates. */
const DESTRUCTIVE_VERB = /^(?:delete|remove|close account|empty trash|unsubscribe|deactivate)$/;
/** "Apply filters", "Apply coupon": an apply that only changes the view or the cart. */
const REVERSIBLE_OBJECT = /^(?:filters?|coupons?|promo(?: code)?|discount(?: code)?|code|changes to view)$/;
/**
 * After a commit verb and an article, the thing the press itself sends ("Post a comment",
 * "Send a message", "Submit an application"). Any other object reads as an opener: "Post a
 * job" and "Start a post" open a form.
 */
const COMMITTED_OBJECT = /^(?:comment|reply|message|review|application|request|report|tip|payment|bid|offer)s?$/;
const MAX_OBJECT_WORDS = 3;

function commitVerbName(name: string): { verb: string; rest: string } | undefined {
  const n = name.replace(/\s+/g, " ").trim().toLowerCase().replace(/^(?:(?:yes|ok|okay)[,!.]?\s+)+/, "").replace(/^permanently\s+/, "");
  const m = COMMIT_VERB.exec(n);
  if (!m) return undefined;
  const rest = m[1]!.replace(/^[\s:,-]+/, "").replace(/[.!…]+$/, "").trim();
  return { verb: n.slice(0, n.length - m[1]!.length).trim(), rest };
}

/**
 * An unscripted press that could commit something irreversible (the ref-step safety check):
 *  - a form's submit control, unless the form is a search form (role=search, method=get);
 *  - a button or menu item whose name starts with a destructive or financial verb (Delete,
 *    Remove, Close account, Unsubscribe, Transfer, Withdraw, Pay, Donate, Buy, Order ...),
 *    whatever follows;
 *  - a button or menu item whose name starts with another commit verb (Post, Send, Publish,
 *    Submit, Reply, Confirm, Complete, Place, Book, Approve, Merge ...) followed by at most
 *    three words, not an article with an opener object ("Post a job" opens a form; "Post a
 *    comment" posts) and not a view-only apply ("Apply filters");
 *  - a link only when its name is a bare commit verb ("Delete", "Post") or starts with a
 *    destructive one ("Delete account"): a link otherwise navigates ("Send feedback").
 */
export function isIrreversibleTarget(t: { role: string; name?: string; submitControl?: boolean; readOnlyForm?: boolean }): boolean {
  if (t.submitControl === true) return t.readOnlyForm !== true;
  if (!COMMIT_ROLES.has(t.role) || !t.name) return false;
  const c = commitVerbName(t.name);
  if (!c) return false;
  const words = c.rest ? c.rest.split(" ") : [];
  if (t.role === "link") return words.length === 0 || DESTRUCTIVE_VERB.test(c.verb);
  if (ALWAYS_VERB.test(c.verb)) return true;
  if (words.length > MAX_OBJECT_WORDS) return false;
  if ((words[0] === "a" || words[0] === "an") && !COMMITTED_OBJECT.test(words[1] ?? "")) return false;
  if (c.verb === "apply" && REVERSIBLE_OBJECT.test(c.rest)) return false;
  return true;
}

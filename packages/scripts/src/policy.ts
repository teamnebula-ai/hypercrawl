/**
 * Action policy: the caller's last word before a script's irreversible step in
 * confirm mode. This is where per-account caps, quiet hours and owner settings
 * plug in; the runtime asks once, right before it claims the idempotency key, and
 * a refusal stops the run with failure kind `policy_blocked` (nothing claimed,
 * nothing performed). The default allows everything.
 *
 * Separately from this hook, acting on LinkedIn is always refused unless the run
 * passes `allowLinkedInActing: true`: LinkedIn acting is blocked product-wide and
 * lifting it is an explicit owner decision, not something a caps policy should
 * switch on by accident.
 */
import type { ClaimRequest, ClaimResult } from "./idempotency.js";
import type { Intent } from "./schema.js";

export interface ActionPolicyContext {
  scriptId: string;
  scriptVersion: number;
  intent: Intent;
  /** Idempotency scope (tenant / account). */
  scope: string;
  stepId: string;
  /** Hostname of the page the irreversible step is about to act on. */
  host: string;
  url: string;
}

export type ActionPolicyDecision = { allow: true } | { allow: false; reason: string };

/** The outcome of {@link ActionPolicy.admit}: refused, or allowed together with the claim's result. */
export type ActionAdmission = { allow: false; reason: string } | { allow: true; claim: ClaimResult };

export interface ActionPolicy {
  beforeIrreversible(ctx: ActionPolicyContext): Promise<ActionPolicyDecision>;
  /**
   * Optional atomic form. When a policy has it, a confirm run calls it INSTEAD of
   * beforeIrreversible followed by the idempotency claim: the policy checks and claims
   * as one step, so concurrent runs cannot all pass a cap or a minimum gap before any of
   * them has claimed. `claim` makes the store's claim (call it only when allowing). A
   * policy whose history is the receipts table itself may claim `req` in its own
   * transaction instead. Only a successful claim counts as an action.
   */
  admit?(ctx: ActionPolicyContext, req: ClaimRequest, claim: () => Promise<ClaimResult>): Promise<ActionAdmission>;
  /**
   * Optional, with admit: the runtime released the claim `admit` made for `req`, because the
   * run failed before anything irreversible was pressed (a pacing refusal, a target that would
   * not take the press). The action never happened, so it must stop counting toward caps. A
   * policy whose history is the receipts table needs nothing here (the release deletes the row).
   * Never called once an irreversible step may have run: that action keeps counting.
   */
  release?(req: ClaimRequest): Promise<void>;
}

export const allowAllPolicy: ActionPolicy = {
  async beforeIrreversible() {
    return { allow: true };
  },
};

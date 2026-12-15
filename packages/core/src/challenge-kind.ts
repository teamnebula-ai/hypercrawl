/**
 * What kind of block a page is, for deciding how long waiting for it is worth.
 *
 * Some interstitials are JS proof-of-work pages (Cloudflare "Just a moment", AWS WAF): a real
 * browser runs them, earns a token cookie and reloads to the page, so polling can pay off.
 * Everything else that looks blocked (a DataDome or PerimeterX captcha gate, an Akamai or
 * Imperva denial page, a contentless shell) only changes when a person or a solver acts, so
 * polling a page that has stopped changing just spends the caller's time.
 */
import { assessBlock } from "./escalate.js";

export type ChallengeKind = "self-solving" | "static";

/** Wait for a self-solving challenge (ms). HYPERCRAWL_CHALLENGE_WAIT_MS. */
export const DEFAULT_CHALLENGE_WAIT_MS = 8_000;
/** How long a block page may stay unchanged before it is given up on (ms). HYPERCRAWL_STATIC_BLOCK_WAIT_MS. */
export const DEFAULT_STATIC_BLOCK_WAIT_MS = 3_000;

function nonNegativeMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function challengeWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  return nonNegativeMs(env.HYPERCRAWL_CHALLENGE_WAIT_MS, DEFAULT_CHALLENGE_WAIT_MS);
}

export function staticBlockWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  return nonNegativeMs(env.HYPERCRAWL_STATIC_BLOCK_WAIT_MS, DEFAULT_STATIC_BLOCK_WAIT_MS);
}

/** Signals (see assessBlock) that mean a browser can solve the interstitial by running it. */
const SELF_SOLVING = [
  /^structural:cloudflare:(?:challenge-platform|chl-opt|verification|challenge-form|challenge-element)$/,
  /^structural:akamai:bot-manager-challenge$/,
  /^heading:(?:just a moment|checking your browser)/,
  /^text:(?:just a moment|checking your browser)/,
];
const AWS_WAF = /\bgokuProps\b|\bawswafcookie\b|aws-waf-token|AwsWafIntegration/i;

/** Classify a page already judged blocked. Anything not recognisably self-solving is static. */
export function challengeKind(html: string, status?: number): ChallengeKind {
  if (AWS_WAF.test(html)) return "self-solving";
  const { reasons } = assessBlock(html, status);
  return reasons.some((r) => SELF_SOLVING.some((p) => p.test(r))) ? "self-solving" : "static";
}

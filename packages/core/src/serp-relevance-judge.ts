import type { SerpResult } from "./serp.js";

/**
 * Optional advisory relevance check for a SERP result set. HyperCrawl ships no
 * judge; a caller can inject one (an LLM classifier, a rules engine) and the
 * search paths will drop result sets it confidently marks off topic.
 * Deterministic search guards remain authoritative either way.
 */
export type SerpRelevanceChoice = "relevant" | "off_topic" | "needs_review";

export type SerpRelevanceVerdict = SerpRelevanceChoice | "unavailable";

export interface SerpRelevanceAssessment {
  verdict: SerpRelevanceVerdict;
  confidence?: number;
  probabilities?: Record<SerpRelevanceChoice, number>;
  decisionId?: string;
  model?: string;
  costUsd?: number;
}

export interface SerpRelevanceJudge {
  assess(query: string, results: readonly SerpResult[], timeoutMs?: number): Promise<SerpRelevanceAssessment>;
}

/** True only for a confident off-topic verdict with a clear margin over the alternatives. */
export function shouldDiscardForRelevance(assessment: SerpRelevanceAssessment): boolean {
  if (assessment.verdict !== "off_topic" || (assessment.confidence ?? 0) < 0.8) return false;
  const probabilities = assessment.probabilities;
  if (!probabilities) return false;
  const strongestAlternative = Math.max(probabilities.relevant, probabilities.needs_review);
  return probabilities.off_topic - strongestAlternative >= 0.2;
}

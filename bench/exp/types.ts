/**
 * Phase 5 experiment: shared contracts between the sampler, the LLM labeller, the live
 * runner and the analysis. See docs/prd/10x-phase5-experiment.md §12.
 *
 * Holdout data (snapshots, gold, live results) lives OUTSIDE the repo, under
 * HYPERCRAWL_EXP_DIR (default ~/Stash/hypercrawl-exp). Nothing here may name a host,
 * account or deployment.
 */
import type { Category } from "../live/corpus.js";

export type Split = "dev" | "holdout";

/** Experiment strata. `nonEnglish` pages also carry their page-type category. */
export type Stratum = Category | "nonEnglish";

/** One sampled page, before capture. Written by the sampler, read by bench:capture lists. */
export interface SampledUrl {
  url: string;
  host: string;
  category: Category;
  stratum: Stratum;
  split: Split;
  /** Where the URL came from: "ranked-list:<bucket>" | "targeted:<list>" | "phase4-corpus". */
  frame: string;
  seed: number;
}

export type TaskKind = "block" | "read" | "data" | "extract";

/** Gold for one page, from two independent LLM labellers + mechanical checks (+ adjudicator). */
export interface ExpGold {
  pageId: string;
  url: string;
  split: Split;
  stratum: Stratum;
  /** contentHash of the snapshot labelled. */
  labelledHash: string;
  block?: { blocked: boolean };
  /** 3 key sentences that must appear in a correct markdown read; 1 boilerplate sentence. */
  read?: { key: string[]; boilerplate?: string };
  data?: { needle: string; expectSuccess: boolean };
  extract?: { fields: Record<string, string> };
  /** Per task: "agreed" | "adjudicated" | "excluded:<reason>". Only agreed/adjudicated tasks are scored. */
  status: Partial<Record<TaskKind, string>>;
  labellers: string[];
}

export type ArmName = "A-main" | "B-branch" | "C-readability" | "D-variant";

/** What one arm returned for one page in one live round. */
export interface ArmResult {
  arm: ArmName;
  round: number;
  pageId: string;
  url: string;
  startedAt: string;
  /** The arm's own call: does the page look blocked? null = the arm has no such signal. */
  blocked: boolean | null;
  /** Markdown of the main content (read intent). null when the arm returned nothing. */
  markdown: string | null;
  /** Data-intent outcome: did the arm claim success, and the data it returned (stringified). */
  data: { claimedSuccess: boolean; payload: string } | null;
  /** Fields from the LLM-free cheap rung (extract task), if any. */
  fields: Record<string, string> | null;
  latencyMs: number;
  /** Seconds a real browser was used (0 when never escalated). */
  browserSeconds: number;
  bytesFetched: number;
  /** Rungs/steps used, in order, for diagnosis. */
  path: string[];
  error?: string;
}

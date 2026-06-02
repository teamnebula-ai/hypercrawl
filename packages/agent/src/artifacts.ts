/**
 * @hypercrawl/agent — artifacts.ts (Phase 2 RUN ARTIFACTS).
 *
 * Persist run evidence: write each step's screenshot + a transcript.json under
 * `<dataDir>/agent-runs/<runId>/`. Pure fs. Tested with a temp dataDir + fake
 * step data.
 *
 * IMPORTANT: runId is a PARAMETER supplied by the caller. This module must NOT
 * generate it internally with any wall-clock or RNG API — it accepts the id
 * argument and derives every path deterministically from `runId` + `step.index`.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AgentResult, DriverResult, TranscriptStep } from "./types.js";

/** Where a run's artifacts were written. */
export interface ArtifactPaths {
  /** Directory `<dataDir>/agent-runs/<runId>/`. */
  runDir: string;
  /** Path to the written transcript.json. */
  transcriptPath: string;
  /** Paths to each written screenshot PNG, in step order. */
  screenshotPaths: string[];
}

/** Deterministic run directory for a given dataDir + runId. */
function runDirFor(dataDir: string, runId: string): string {
  return join(dataDir, "agent-runs", runId);
}

/** Deterministic screenshot filename for a step (no clock/RNG). */
function stepScreenshotName(step: TranscriptStep): string {
  return `step-${step.index}.png`;
}

/** The first driver result on a step that carried a screenshot, if any. */
function firstScreenshot(step: TranscriptStep): string | undefined {
  for (const r of step.results) {
    const shot = (r.driver as DriverResult | undefined)?.screenshotBase64;
    if (typeof shot === "string" && shot.length > 0) return shot;
  }
  return undefined;
}

/**
 * Write a single step's screenshot (base64 PNG) under the run dir. Exposed for
 * incremental persistence during a run. Returns the written file path. `runId`
 * and `step.index` (not any clock/RNG) determine the filename.
 */
export async function writeStepScreenshot(
  dataDir: string,
  runId: string,
  step: TranscriptStep,
  screenshotBase64: string,
): Promise<string> {
  const runDir = runDirFor(dataDir, runId);
  await mkdir(runDir, { recursive: true });
  const path = join(runDir, stepScreenshotName(step));
  await writeFile(path, Buffer.from(screenshotBase64, "base64"));
  return path;
}

/**
 * Persist a full run: write transcript.json and one PNG per step that produced a
 * screenshot, under `<dataDir>/agent-runs/<runId>/`. `runId` is caller-supplied.
 */
export async function writeRunArtifacts(
  dataDir: string,
  runId: string,
  result: AgentResult,
): Promise<ArtifactPaths> {
  const runDir = runDirFor(dataDir, runId);
  await mkdir(runDir, { recursive: true });

  const screenshotPaths: string[] = [];
  for (const step of result.transcript) {
    const shot = firstScreenshot(step);
    if (shot === undefined) continue;
    screenshotPaths.push(await writeStepScreenshot(dataDir, runId, step, shot));
  }

  const transcriptPath = join(runDir, "transcript.json");
  await writeFile(transcriptPath, JSON.stringify(result, null, 2), "utf8");

  return { runDir, transcriptPath, screenshotPaths };
}

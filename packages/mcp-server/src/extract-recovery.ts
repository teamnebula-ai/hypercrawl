import { runExtractTool, stampStructure, type ExtractResult } from "@hypercrawl/core";
import type { Template, ToolDef } from "@hypercrawl/shared";

export interface ExtractionDrift {
  expectedFields: string[];
  missingFields: string[];
  score: number;
}

export const DEFAULT_EXTRACTION_DRIFT_THRESHOLD = 0.3;

function selectorFields(tool: ToolDef): string[] {
  return "selectors" in tool._ghost_meta ? Object.keys(tool._ghost_meta.selectors).sort() : [];
}

/** Compare an extraction result with the stored selector contract. */
export function detectExtractionDrift(tool: ToolDef, result: ExtractResult): ExtractionDrift {
  const expectedFields = selectorFields(tool);
  const missing = new Set(result.misses);
  for (const field of expectedFields) {
    if (!result.fields[field]?.length) missing.add(field);
  }
  const missingFields = [...missing].sort();
  return {
    expectedFields,
    missingFields,
    score: expectedFields.length === 0 ? 0 : missingFields.length / expectedFields.length,
  };
}

export interface RegenerateExtractorInput {
  url: string;
  html: string;
  currentTemplate: Template;
  toolName: string;
  currentResult: ExtractResult;
  threshold?: number;
  generate: (input: { url: string; html: string; signal?: AbortSignal }) => Promise<Template>;
  signal?: AbortSignal;
  /** Independent page sample used to keep one poisoned snapshot from self-validating. */
  verifyHtml?: () => Promise<string>;
  promote: (tool: ToolDef) => Promise<void>;
}

export interface RegenerateExtractorResult {
  attempted: boolean;
  promoted: boolean;
  reason:
    | "below-threshold"
    | "no-selector-contract"
    | "schema-changed"
    | "not-improved"
    | "verification-failed"
    | "promoted";
  driftScore: number;
}

/**
 * Regenerate a broken selector tool and promote it only when it preserves the
 * stored field contract and extracts more of that contract from the same page.
 */
export async function regenerateExtractor(
  input: RegenerateExtractorInput,
): Promise<RegenerateExtractorResult> {
  const currentTool = input.currentTemplate.tools.find((tool) => tool.name === input.toolName);
  if (!currentTool) {
    return { attempted: false, promoted: false, reason: "no-selector-contract", driftScore: 0 };
  }
  const drift = detectExtractionDrift(currentTool, input.currentResult);
  if (drift.expectedFields.length === 0) {
    return { attempted: false, promoted: false, reason: "no-selector-contract", driftScore: 0 };
  }
  if (drift.score < (input.threshold ?? DEFAULT_EXTRACTION_DRIFT_THRESHOLD)) {
    return { attempted: false, promoted: false, reason: "below-threshold", driftScore: drift.score };
  }

  const candidateTemplate = await input.generate({
    url: input.url,
    html: input.html,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  input.signal?.throwIfAborted();
  const candidateTool = candidateTemplate.tools.find((tool) => tool.name === input.toolName);
  if (!candidateTool) {
    return { attempted: true, promoted: false, reason: "schema-changed", driftScore: drift.score };
  }
  const candidateMeta = candidateTool._ghost_meta;
  const currentMeta = currentTool._ghost_meta;
  if (!("selectors" in candidateMeta) || !("selectors" in currentMeta)) {
    return { attempted: true, promoted: false, reason: "schema-changed", driftScore: drift.score };
  }
  const candidateFields = new Set(Object.keys(candidateMeta.selectors));
  if (
    candidateMeta.type !== "extract" ||
    currentMeta.type !== "extract" ||
    candidateMeta.domain !== currentMeta.domain ||
    candidateMeta.url_pattern !== currentMeta.url_pattern ||
    candidateFields.size !== drift.expectedFields.length ||
    drift.expectedFields.some((field) => !candidateFields.has(field))
  ) {
    return { attempted: true, promoted: false, reason: "schema-changed", driftScore: drift.score };
  }

  const promotedTool: ToolDef = stampStructure(
    {
      ...currentTool,
      _ghost_meta: {
        ...currentMeta,
        selectors: candidateMeta.selectors,
        version: candidateMeta.version,
        generated_at: candidateMeta.generated_at,
      },
    },
    input.html, // refreshed on this page: remember its structure
  );
  const candidateResult = runExtractTool(promotedTool, input.html);
  const missingOriginalFields = drift.expectedFields.filter(
    (field) => !candidateResult.fields[field]?.length,
  );
  const candidateScore = missingOriginalFields.length / drift.expectedFields.length;
  if (candidateScore >= drift.score) {
    return { attempted: true, promoted: false, reason: "not-improved", driftScore: drift.score };
  }

  if (input.verifyHtml) {
    input.signal?.throwIfAborted();
    let verificationHtml: string;
    try {
      verificationHtml = await input.verifyHtml();
    } catch {
      return { attempted: true, promoted: false, reason: "verification-failed", driftScore: drift.score };
    }
    input.signal?.throwIfAborted();
    const verificationCurrent = detectExtractionDrift(
      currentTool,
      runExtractTool(currentTool, verificationHtml),
    );
    const verificationCandidate = detectExtractionDrift(
      promotedTool,
      runExtractTool(promotedTool, verificationHtml),
    );
    if (verificationCandidate.score >= verificationCurrent.score) {
      return { attempted: true, promoted: false, reason: "verification-failed", driftScore: drift.score };
    }
  }

  input.signal?.throwIfAborted();
  await input.promote(promotedTool);
  return { attempted: true, promoted: true, reason: "promoted", driftScore: drift.score };
}

import { runExtractTool, type ExtractResult } from "@hypercrawl/core";
import type { Template, ToolDef } from "@hypercrawl/shared";

export interface ExtractionDrift {
  expectedFields: string[];
  missingFields: string[];
  score: number;
}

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
  generate: (input: { url: string; html: string }) => Promise<Template>;
  promote: (template: Template) => Promise<void>;
}

export interface RegenerateExtractorResult {
  attempted: boolean;
  promoted: boolean;
  reason: "below-threshold" | "no-selector-contract" | "schema-changed" | "not-improved" | "promoted";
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
  if (drift.score < (input.threshold ?? 0.3)) {
    return { attempted: false, promoted: false, reason: "below-threshold", driftScore: drift.score };
  }

  const candidateTemplate = await input.generate({ url: input.url, html: input.html });
  const candidateTool = candidateTemplate.tools.find((tool) => tool.name === input.toolName);
  if (!candidateTool) {
    return { attempted: true, promoted: false, reason: "schema-changed", driftScore: drift.score };
  }
  const candidateFields = new Set(selectorFields(candidateTool));
  if (drift.expectedFields.some((field) => !candidateFields.has(field))) {
    return { attempted: true, promoted: false, reason: "schema-changed", driftScore: drift.score };
  }

  const candidateResult = runExtractTool(candidateTool, input.html);
  const candidateDrift = detectExtractionDrift(candidateTool, candidateResult);
  if (candidateDrift.score >= drift.score) {
    return { attempted: true, promoted: false, reason: "not-improved", driftScore: drift.score };
  }

  const promotedTemplate: Template = {
    ...input.currentTemplate,
    version: input.currentTemplate.version + 1,
    updated_at: new Date().toISOString(),
    tools: input.currentTemplate.tools.map((tool) =>
      tool.name === input.toolName ? candidateTool : tool,
    ),
  };
  await input.promote(promotedTemplate);
  return { attempted: true, promoted: true, reason: "promoted", driftScore: drift.score };
}

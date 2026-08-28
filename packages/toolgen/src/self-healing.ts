import { Template, ToolDef, SelectorSet, SelectorSchema, SelectorMethodSchema } from "@hypercrawl/shared";
import { z } from "zod";
import { generateTemplate } from "./generate.js";

// Threshold for schema drift detection (percentage difference in field types/names)
const DRIFT_THRESHOLD = 0.3; // 30% structural change triggers regeneration

interface SchemaDriftResult {
  needsRegen: boolean;
  divergenceScore: number;
  changedFields: string[];
}

/**
 * Detect schema drift between an old template and new extraction output.
 * Compares tool structure, field names, types to quantify divergence.
 */
export async function detectSchemaDrift(
  oldTemplate: Template,
  newExtractors: ToolDef[],
): Promise<SchemaDriftResult> {
  const changedFields: string[] = [];

  for (const tool of newExtractors) {
    const oldTool = oldTemplate.tools.find((t) => t.name === tool.name);
    if (!oldTool) {
      continue; // New tool, no drift to compute
    }

    const fieldsOld = Object.keys(oldTool.inputSchema);
    const fieldsNew = Object.keys(tool.inputSchema);

    const commonFields = new Set(fieldsOld.filter((f) => fieldsNew.includes(f)));
    const addedFields = fieldsNew.filter((f) => !commonFields.has(f));
    const removedFields = fieldsOld.filter((f) => !commonFields.has(f));

    for (const field of addedFields) {
      changedFields.push(`${tool.name}.${field}`);
    }
    for (const field of removedFields) {
      changedFields.push(`${tool.name}.${field}`);
    }
  }

  // Estimate drift based on changed fields relative to total unique fields across old templates
  const totalOldFields = new Set(oldTemplate.tools.flatMap((t) => Object.keys(t.inputSchema)));
  const divergenceScore = Math.min(1, changedFields.length / Math.max(totalOldFields.size, 1));

  return {
    needsRegen: divergenceScore >= DRIFT_THRESHOLD,
    divergenceScore,
    changedFields,
  };
}

/**
 * Regenerate extractors for a given URL with various strategies.
 * Tries multiple approaches and returns the most successful result.
 */
export async function selfHealingExtraction(
  url: string,
  oldTemplate: Template,
  llmClient: { complete(prompt: string): Promise<string> },
  retries: number = 3,
): Promise<Template | null> {
  let lastValidTemplate: Template | null = oldTemplate;
  const attempts = [];

  for (let i = 0; i < retries; i++) {
    attempts.push(`Attempt ${i + 1}:`);

    try {
      // Build a modified prompt emphasizing robustness
      const html = await fetch(url).then((r) => r.text()).catch(() => null);

      const newTemplate = await generateTemplate({ url, html });

      // Verify new template has more stable selectors (higher confidence)
      for (const tool of newTemplate.tools) {
        if (tool._ghost_meta.selectors) {
          const selectorConfidence = Object.values(tool._ghost_meta.selectors).reduce(
            (sum: number, s: SelectorSet) => sum + (s.primary.confidence || 0), 0);
          // Require higher confidence for regeneration
          if (selectorConfidence < 0.7) {
            throw new Error("Low selector confidence in regenerated template");
          }
        }
      }

      lastValidTemplate = newTemplate;
    } catch (e: any) {
      attempts.push(`Failed: ${e.message}`);
    }
  }

  // Return the most recent valid template, or null if all failed
  return lastValidTemplate || null;
}

/**
 * Full self-healing loop: detect drift -> regenerate -> validate -> promote.
 * Returns the new template if regeneration succeeded, otherwise returns old.
 */
export async function selfHealingLoop(
  url: string,
  oldTemplate: Template,
  llmClient: { complete(prompt: string): Promise<string> },
  validationTests: Array<{ html: string; expectedFields: Set<string> }>,
): Promise<Template> {
  // Step 1: Generate a new extraction
  const newExtractors = await generateTemplate({ url, html: "" }).then((t) => t.tools);

  // Step 2: Detect drift
  const driftResult = await detectSchemaDrift(oldTemplate, newExtractors);

  if (!driftResult.needsRegen) {
    return oldTemplate; // No drift detected, keep original
  }

  // Step 3: Regenerate with strategies
  let regeneratedTemplate: Template | null = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    const newTemplate = await selfHealingExtraction(url, oldTemplate, llmClient);
    if (newTemplate) {
      regeneratedTemplate = newTemplate;
      break;
    }
  }

  if (!regeneratedTemplate) {
    // Fallback: return original template
    console.warn("Self-healing: could not regenerate extraction, returning original");
    return oldTemplate;
  }

  // Step 4: Validate against expected schema
  const validationPassed = await validateAgainstSchema(
    regeneratedTemplate,
    validationTests,
  );

  if (validationPassed) {
    return regeneratedTemplate; // Promotion successful
  } else {
    console.warn("Self-healing: regeneration passed drift test but failed validation");
    return oldTemplate; // Roll back to original
  }
}

/**
 * Validate a template against expected schema boundaries.
 */
async function validateAgainstSchema(
  template: Template,
  validationTests: Array<{ html: string; expectedFields: Set<string> }>,
): Promise<boolean> {
  if (validationTests.length === 0) {
    return true; // No tests = pass by default
  }

  for (const test of validationTests) {
    try {
      const toolResult = await extractWithTools(template, test.html);
      const missingFields = test.expectedFields.filter(
        (f) => !(Object.keys(toolResult).includes(f) || Object.values(toolResult).flat().some((v: any) => v === f)),
      );

      if (missingFields.length > 0) {
        console.warn(`Validation failed for ${test.html}: missing fields ${missingFields.join(", ")}`);
        return false;
      }
    } catch (e) {
      console.error(`Validation error:`, e);
      return false;
    }
  }

  return true;
}

/**
 * Simulated extraction using template tools.
 * In production, this would use the actual DOM tools from the template.
 */
async function extractWithTools(template: Template, html: string): Promise<unknown> {
  // Placeholder for actual extraction implementation
  // Would iterate through tool types and execute on DOM
  return { success: true };
}

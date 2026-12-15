import type { PlatformProvider, PlatformResult } from "../types.js";

/**
 * Shared invariants every provider must satisfy. Returns a list of violation
 * strings — empty means conformant. Pure and synchronous so provider test files
 * can assert on it directly without a harness.
 *
 * The prose check is the one that matters most: the whole point of this contract
 * is that structured fields survive. A provider that returns rendered HTML and
 * no structured fields has reintroduced the exact defect this replaced.
 */
export function checkResultShape(result: PlatformResult): string[] {
  const errs: string[] = [];

  if (typeof result.kind !== "string" || result.kind.length === 0) {
    errs.push("kind must be a non-empty string");
  }
  if (!Array.isArray(result.records)) {
    errs.push("records must be an array");
    return errs;
  }
  if (typeof result.engine !== "string" || result.engine.length === 0) {
    errs.push("engine must be a non-empty string");
  }
  if (!Number.isFinite(result.costUsd) || result.costUsd < 0) {
    errs.push("costUsd must be a finite number >= 0");
  }

  result.records.forEach((r, i) => {
    if (typeof r.id !== "string" || r.id.length === 0) {
      errs.push(`records[${i}].id must be a non-empty string`);
    }
    if (r.fields === null || typeof r.fields !== "object" || Array.isArray(r.fields)) {
      errs.push(`records[${i}].fields must be an object`);
    }
  });

  const anyFields = result.records.some(
    (r) => r.fields && typeof r.fields === "object" && Object.keys(r.fields).length > 0,
  );
  if (result.html && result.records.length > 0 && !anyFields) {
    errs.push("html supplied but no record carries structured fields");
  }

  return errs;
}

/** Static invariants on the provider itself. */
export function checkProviderShape(provider: PlatformProvider): string[] {
  const errs: string[] = [];
  if (typeof provider.id !== "string" || provider.id.length === 0) {
    errs.push("id must be a non-empty string");
  }
  if (!Array.isArray(provider.capabilities) || provider.capabilities.length === 0) {
    errs.push("capabilities must be non-empty");
  }
  if (typeof provider.matches !== "function") errs.push("matches must be a function");
  if (typeof provider.fetch !== "function") errs.push("fetch must be a function");
  return errs;
}

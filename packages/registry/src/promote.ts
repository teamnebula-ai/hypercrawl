/**
 * Self-repairing registry — when a stored selector breaks and the heal cascade
 * recovers the element with a fresh selector, we persist that recovery back into
 * the template so the repair survives across requests (the template "heals
 * itself on use"). The recovered selector is appended to the field's `fallbacks`
 * (never replacing the primary — a heal is a structural guess, lower trust than
 * the originally-learned selector), and the template version is bumped.
 *
 * The transform is PURE (operates on a plain Template), so it is unit-testable
 * without a database; `Registry.promoteHealedSelector` is the thin DB wrapper.
 */

import type { Template, Selector, SelectorMethod } from "@hypercrawl/shared";

/**
 * Classify a healed CSS selector by the kind of hook it targets. Heal builds a
 * stable selector preferring `#id` and `data-*` attributes (durable identifier
 * hooks) over tag/class/aria (structural/contextual). The stored `method` is
 * informational — `resolveSelector` ignores it — but keeping it honest helps
 * anyone inspecting a repaired template.
 */
export function classifyHealedSelector(selector: string): SelectorMethod {
  if (/^#/.test(selector.trim()) || /\[data-[\w-]+/.test(selector)) return "by_data";
  return "by_context";
}

export interface PromoteOutcome {
  template: Template;
  /** True only when a new fallback was actually added (and the version bumped). */
  changed: boolean;
}

/**
 * Append `selector` to the fallbacks of `field` in the first selector-bearing
 * tool that carries it, bumping the template version and `updated_at`.
 *
 * Idempotent: if the selector is already the field's primary or one of its
 * fallbacks, this is a no-op (`changed: false`) and the ORIGINAL template is
 * returned untouched — so a page that keeps healing to the same selector does
 * not churn the version on every extract. The input template is never mutated;
 * a successful promotion returns a fresh copy.
 */
export function promoteSelectorInTemplate(
  template: Template,
  field: string,
  selector: Selector,
  now: string,
): PromoteOutcome {
  // Work on a copy so the input is never mutated; the copy is discarded on a
  // no-op (we return the original then).
  const next: Template = structuredClone(template);
  for (const tool of next.tools) {
    const meta = tool._ghost_meta;
    // Only selector-based metas (extract/click/fill/navigate) carry `selectors`;
    // api/hydration tools have nothing to repair.
    if (!("selectors" in meta)) continue;
    const set = meta.selectors[field];
    if (!set) continue;

    const present =
      set.primary.selector === selector.selector ||
      set.fallbacks.some((f) => f.selector === selector.selector);
    if (present) return { template, changed: false };

    set.fallbacks.push(selector);
    next.version += 1;
    next.updated_at = now;
    return { template: next, changed: true };
  }
  return { template, changed: false };
}

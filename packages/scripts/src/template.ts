/**
 * `{{inputs.name}}` / `{{captured.name}}` templates and idempotency key derivation.
 * Substitution is plain text: an input is never parsed or evaluated.
 */
import { createHash } from "node:crypto";

const REF = /\{\{\s*(inputs|captured)\.([A-Za-z_][\w]*)\s*\}\}/g;

export interface TemplateRef {
  scope: "inputs" | "captured";
  name: string;
}

export function templateRefs(text: string): TemplateRef[] {
  return [...text.matchAll(REF)].map((m) => ({ scope: m[1] as TemplateRef["scope"], name: m[2]! }));
}

export interface TemplateContext {
  inputs: Record<string, string | number | boolean>;
  captured: Record<string, string>;
}

/** Fill a template; a reference to a value that is not present throws. */
export function renderTemplate(text: string, ctx: TemplateContext): string {
  return text.replace(REF, (_m, scope: string, name: string) => {
    const bag: Record<string, unknown> = scope === "inputs" ? ctx.inputs : ctx.captured;
    if (!Object.prototype.hasOwnProperty.call(bag, name)) throw new Error(`template value {{${scope}.${name}}} is not available`);
    return String(bag[name]);
  });
}

/**
 * Idempotency key: sha256 over the scope (tenant), the script id, the script's site host
 * (lower-cased) and the rendered key template. The script VERSION is deliberately left
 * out, so re-authoring a script after a redesign cannot repeat an action that already
 * happened. The host is in, because one script id can be authored on several sites
 * (form.contact): the same inputs on another site are another submission.
 */
export function deriveIdempotencyKey<S extends { id: string; idempotency?: { key: string } | undefined; site?: { host: string } }>(
  script: S,
  inputs: Record<string, string | number | boolean>,
  scope = "default",
): string {
  const tpl = script.idempotency?.key;
  if (!tpl) throw new Error(`script ${script.id} declares no idempotency key`);
  const material = renderTemplate(tpl, { inputs, captured: {} });
  const host = script.site ? `${script.site.host.toLowerCase()}\n` : "";
  return createHash("sha256").update(`${scope}\n${script.id}\n${host}${material}`).digest("hex");
}

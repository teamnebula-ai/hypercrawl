import { z } from "zod";

export const SelectorMethodSchema = z.enum(["by_data", "by_context"]);
export type SelectorMethod = z.infer<typeof SelectorMethodSchema>;

export const SelectorSchema = z.object({
  method: SelectorMethodSchema,
  selector: z.string().min(1),
  confidence: z.number().min(0).max(1),
  fingerprint: z.string().optional(),
});
export type Selector = z.infer<typeof SelectorSchema>;

export const SelectorSetSchema = z.object({
  primary: SelectorSchema,
  fallbacks: z.array(SelectorSchema).default([]),
  // Optional heal hints, captured at generation time (all optional so templates
  // stored before they existed still parse). `textHint` is the field's visible
  // text on the page it was generated from; `ariaHint` its aria-label. The
  // structural fingerprint lives on the selector itself (`primary.fingerprint`).
  textHint: z.string().optional(),
  ariaHint: z.string().optional(),
  // true when the field is a list (every match is a value). When absent the
  // field is treated as single-valued for healing purposes: a healed selector
  // must match exactly one element. Direct (unhealed) matches are unaffected.
  multiple: z.boolean().optional(),
});
export type SelectorSet = z.infer<typeof SelectorSetSchema>;

export const ToolTypeSchema = z.enum(["extract", "click", "fill", "navigate", "api", "hydration"]);

// Mirrors api-replay.ts CapturedRequest.
export const CapturedRequestSchema = z.object({
  url: z.string(),
  method: z.string(),
  headers: z.record(z.string(), z.string()),
  body: z.string().optional(),
});
export type CapturedRequest = z.infer<typeof CapturedRequestSchema>;

// Shared base across every ghost-meta shape; the `type` field keys the union.
const ghostMetaBase = {
  domain: z.string(),
  url_pattern: z.string(),
  version: z.number().int().default(1),
  generated_at: z.string(),
};

// DOM structure fingerprint stored with a selector tool (core/dom-structure.ts): lets a
// revisit decide reuse / heal / regenerate before running the tool. Optional, so tools
// stored before it existed parse and behave exactly as before.
export const StructureFingerprintSchema = z.object({
  v: z.literal(1),
  root: z.string(),
  nodes: z.number().int().nonnegative(),
  regions: z.array(z.tuple([z.string(), z.string(), z.number()])),
  sketch: z.string(),
  deps: z.record(z.string(), z.array(z.tuple([z.string(), z.string()]))).optional(),
});
export type StructureFingerprintData = z.infer<typeof StructureFingerprintSchema>;

// Selector-based tools (DOM extract/click/fill/navigate).
export const SelectorsMetaSchema = z.object({
  ...ghostMetaBase,
  type: z.enum(["extract", "click", "fill", "navigate"]),
  selectors: z.record(z.string(), SelectorSetSchema),
  structure: StructureFingerprintSchema.optional(),
});
export type SelectorsMeta = z.infer<typeof SelectorsMetaSchema>;

// API-replay tools: a captured request replayed with fresh cookies.
export const ApiMetaSchema = z.object({
  ...ghostMetaBase,
  type: z.literal("api"),
  request: CapturedRequestSchema,
});
export type ApiMeta = z.infer<typeof ApiMetaSchema>;

// Hydration tools: data lifted from embedded JSON (e.g. __NEXT_DATA__, json-ld).
export const HydrationMetaSchema = z.object({
  ...ghostMetaBase,
  type: z.literal("hydration"),
  source: z.string(),
  path: z.array(z.string()).optional(),
});
export type HydrationMeta = z.infer<typeof HydrationMetaSchema>;

export const GhostMetaSchema = z.union([SelectorsMetaSchema, ApiMetaSchema, HydrationMetaSchema]);
export type GhostMeta = z.infer<typeof GhostMetaSchema>;

export const ToolDefSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  _ghost_meta: GhostMetaSchema,
});
export type ToolDef = z.infer<typeof ToolDefSchema>;

export const TemplateSchema = z.object({
  domain: z.string(),
  url_pattern: z.string(),
  template_version: z.string().default("1.0.0"),
  version: z.number().int().default(1),
  hit_count: z.number().int().default(0),
  created_at: z.string(),
  updated_at: z.string(),
  tools: z.array(ToolDefSchema),
});
export type Template = z.infer<typeof TemplateSchema>;

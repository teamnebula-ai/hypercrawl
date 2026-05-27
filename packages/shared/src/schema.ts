import { z } from "zod";

export const SelectorMethodSchema = z.enum(["by_data", "by_context"]);

export const SelectorSchema = z.object({
  method: SelectorMethodSchema,
  selector: z.string().min(1),
  confidence: z.number().min(0).max(1),
});
export type Selector = z.infer<typeof SelectorSchema>;

export const SelectorSetSchema = z.object({
  primary: SelectorSchema,
  fallbacks: z.array(SelectorSchema).default([]),
});
export type SelectorSet = z.infer<typeof SelectorSetSchema>;

export const ToolTypeSchema = z.enum(["extract", "click", "fill", "navigate"]);

export const GhostMetaSchema = z.object({
  domain: z.string(),
  url_pattern: z.string(),
  type: ToolTypeSchema,
  version: z.number().int().default(1),
  generated_at: z.string(),
  selectors: z.record(z.string(), SelectorSetSchema),
});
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

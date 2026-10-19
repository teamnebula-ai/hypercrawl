import { TemplateSchema, type Template, type ToolDef, ToolDefSchema } from "@hypercrawl/shared";
import { z } from "zod";
import { buildPrompt } from "./prompt.js";

export interface LlmClient {
  complete(prompt: string, signal?: AbortSignal): Promise<string>;
}

export interface GenerateInput {
  url: string;
  html: string;
  now?: string;
  signal?: AbortSignal;
}

function stripFences(s: string): string {
  // Multi-line fenced block (possibly surrounded by prose): the opening fence's
  // info string runs to the first newline; the CLOSING fence is anchored to a
  // line boundary (`\n``` ` then whitespace/EOF) instead of the first ``` anywhere.
  // A valid JSON body can never hold a real newline inside a string, so `\n``` `
  // can only be the closing delimiter — a payload that itself contains an inline
  // ``` (e.g. a code sample the model copied into a field) is no longer truncated
  // mid-parse (#114). This is the common case.
  const m = s.match(/```(?:json)?[^\n]*\n([\s\S]*?)\n```(?:\s|$)/);
  if (m) return m[1]!.trim();
  // Compact single-line fence, e.g. ```json{"tools":[]}``` (no newline anywhere —
  // a habit of smaller/quantized models). The line-anchored regex above can't
  // match it, so the old code returned the string WITH fences and JSON.parse threw
  // ("LLM did not return valid JSON"), losing the whole generation — the same F6
  // failure #115 fixed in the Hermes parser (som-step already handled it). Strip a
  // leading ``` + optional alnum language tag and the trailing ``` (both anchored).
  const trimmed = s.trim();
  if (trimmed.startsWith("```") && trimmed.endsWith("```")) {
    return trimmed.replace(/^```[a-zA-Z0-9]*/, "").replace(/```$/, "").trim();
  }
  return trimmed;
}

const ResponseSchema = z.object({ tools: z.array(ToolDefSchema) });

export async function generateTemplate(input: GenerateInput, llm: LlmClient): Promise<Template> {
  const u = new URL(input.url);
  const domain = u.hostname;
  const url_pattern = `${u.hostname}${u.pathname}`;
  const now = input.now ?? new Date().toISOString();

  const raw = await llm.complete(buildPrompt(input.url, input.html), input.signal);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFences(raw));
  } catch {
    throw new Error(`toolgen: LLM did not return valid JSON. Got: ${raw.slice(0, 200)}`);
  }
  const { tools } = ResponseSchema.parse(parsed);
  const stampedTools: ToolDef[] = tools.map((t) => ({
    ...t,
    _ghost_meta: { ...t._ghost_meta, domain, url_pattern, generated_at: now },
  }));
  return TemplateSchema.parse({
    domain, url_pattern, template_version: "1.0.0", version: 1, hit_count: 0,
    created_at: now, updated_at: now, tools: stampedTools,
  });
}

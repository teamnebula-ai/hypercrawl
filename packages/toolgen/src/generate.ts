import { TemplateSchema, type Template, type ToolDef, ToolDefSchema } from "@hypercrawl/shared";
import { z } from "zod";
import { buildPrompt } from "./prompt.js";

export interface LlmClient {
  complete(prompt: string): Promise<string>;
}

export interface GenerateInput {
  url: string;
  html: string;
  now?: string;
}

function stripFences(s: string): string {
  // Anchor the CLOSING fence to a line boundary (`\n``` ` then whitespace/EOF)
  // instead of matching the first ``` anywhere. A valid JSON body can never hold
  // a real newline inside a string, so `\n``` ` can only be the closing delimiter
  // — a payload that itself contains an inline ``` (e.g. a code sample the model
  // copied into a field) is no longer truncated mid-parse. Mirrors the anchored
  // fence-stripping already used in agent/{model-hermes,som-step}.ts.
  const m = s.match(/```(?:json)?[^\n]*\n([\s\S]*?)\n```(?:\s|$)/);
  return (m ? m[1]! : s).trim();
}

const ResponseSchema = z.object({ tools: z.array(ToolDefSchema) });

export async function generateTemplate(input: GenerateInput, llm: LlmClient): Promise<Template> {
  const u = new URL(input.url);
  const domain = u.hostname;
  const url_pattern = `${u.hostname}${u.pathname}`;
  const now = input.now ?? new Date().toISOString();

  const raw = await llm.complete(buildPrompt(input.url, input.html));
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

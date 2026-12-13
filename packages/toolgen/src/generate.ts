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

/** Index of the matching `}` for the object that starts at `start`, or -1. */
function matchingObjectEnd(text: string, start: number): number {
  if (text[start] !== "{") return -1;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Recover `{ tools: [...] }` when the model cut off mid-token. Keeps every
 * complete top-level object in the tools array that still JSON-parses; a
 * trailing half-object is dropped. Returns undefined when nothing usable remains.
 */
export function recoverTruncatedToolsPayload(text: string): { tools: unknown[] } | undefined {
  const marker = text.match(/"tools"\s*:\s*\[/);
  if (!marker || marker.index === undefined) return undefined;
  let i = marker.index + marker[0].length;
  const tools: unknown[] = [];
  while (i < text.length) {
    while (i < text.length && /[\s,]/.test(text[i]!)) i += 1;
    if (i >= text.length || text[i] === "]") break;
    if (text[i] !== "{") break;
    const end = matchingObjectEnd(text, i);
    if (end < 0) break;
    try {
      tools.push(JSON.parse(text.slice(i, end + 1)));
    } catch {
      break;
    }
    i = end + 1;
  }
  return tools.length > 0 ? { tools } : undefined;
}

function parseLlmToolsPayload(raw: string): unknown {
  const text = stripFences(raw);
  try {
    return JSON.parse(text);
  } catch {
    const recovered = recoverTruncatedToolsPayload(text);
    if (recovered) return recovered;
    throw new Error(`toolgen: LLM did not return valid JSON. Got: ${raw.slice(0, 200)}`);
  }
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
    parsed = parseLlmToolsPayload(raw);
  } catch (err) {
    throw err;
  }

  // Prefer strict schema validation. When recovery returned a mixed list (complete
  // tools + junk), keep only ToolDef-valid entries instead of failing the run.
  let tools: ToolDef[];
  const strict = ResponseSchema.safeParse(parsed);
  if (strict.success) {
    tools = strict.data.tools;
  } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { tools?: unknown }).tools)) {
    tools = (parsed as { tools: unknown[] }).tools.flatMap((tool) => {
      const one = ToolDefSchema.safeParse(tool);
      return one.success ? [one.data] : [];
    });
    if (tools.length === 0) {
      throw new Error(`toolgen: LLM did not return valid JSON. Got: ${raw.slice(0, 200)}`);
    }
  } else {
    throw new Error(`toolgen: LLM did not return valid JSON. Got: ${raw.slice(0, 200)}`);
  }

  const stampedTools: ToolDef[] = tools.map((t) => ({
    ...t,
    _ghost_meta: { ...t._ghost_meta, domain, url_pattern, generated_at: now },
  }));
  return TemplateSchema.parse({
    domain, url_pattern, template_version: "1.0.0", version: 1, hit_count: 0,
    created_at: now, updated_at: now, tools: stampedTools,
  });
}

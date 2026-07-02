/**
 * @hypercrawl/agent — model-hermes.ts.
 *
 * createHermesAgentModel builds an AgentModel over a Hermes single-shot TEXT
 * endpoint. Hermes has NO native tool-calling and NO vision, so the multi-turn
 * tool-use loop is emulated with a ReAct-over-text shim: each step we render the
 * transcript + tool list into one prompt, ask for EXACTLY ONE JSON action, and
 * parse it back into a synthetic ToolCall (or a finish/plain-text turn).
 *
 * The transport (a function that POSTs the prompt and returns text) is
 * INJECTABLE so model-hermes.test.ts runs with a fake — no network. Pure
 * buildHermesPrompt / parseHermesAction helpers are exported for unit tests,
 * mirroring model.ts's buildX/parseX style.
 */

import type {
  AgentModel,
  AssistantTurn,
  AgentMessage,
  ToolSpec,
  ToolCall,
  AssistantContentBlock,
  UserContentBlock,
} from "./types.js";
import { isToolType, type ToolType } from "./tools.js";

/**
 * Low-level transport seam. A function that takes a rendered Hermes request
 * (system + prompt + optional model) and returns the model's raw text reply.
 * Injected so tests can supply a fake; prod uses the default HTTP transport.
 */
export type HermesTransport = (body: {
  system: string;
  prompt: string;
  model?: string;
}) => Promise<string>;

export interface CreateHermesAgentModelOptions {
  /** Base URL of the Hermes gateway (default transport POSTs `${baseUrl}/llm/generate`). */
  baseUrl: string;
  /** Optional bearer token; sent as `Authorization: Bearer <token>` when present. */
  token?: string;
  /** Model id forwarded to the gateway (Hermes is flat-cost/OAuth). */
  model?: string;
  /** Injected transport (tests pass a fake; prod omits to use the default HTTP fetch). */
  transport?: HermesTransport;
  /** Max output tokens per turn (forwarded to the gateway when it honors it). */
  maxTokens?: number;
}

const DEFAULT_MAX_TOKENS = 4096;

/**
 * Build the default HTTP transport: POST the rendered request to
 * `${baseUrl}/llm/generate` (Bearer token when present) and return `json.text`.
 */
function makeHttpTransport(
  baseUrl: string,
  token: string | undefined,
  maxTokens: number,
): HermesTransport {
  return async (body) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }
    const res = await fetch(`${baseUrl}/llm/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...body, maxTokens }),
    });
    const json = (await res.json()) as { text?: unknown };
    return typeof json.text === "string" ? json.text : "";
  };
}

/**
 * Render a tool's presentable one-liner for the system prompt: its name,
 * description, and the keys of its input_schema.properties (Hermes can't consume
 * JSON Schema, so we surface the param names it should populate).
 */
function describeTool(t: ToolSpec): string {
  const keys = Object.keys(t.input_schema.properties ?? {});
  const params = keys.length > 0 ? keys.join(", ") : "(no params)";
  return `- ${t.name}: ${t.description} [input keys: ${params}]`;
}

/**
 * Serialize one AgentMessage into transcript lines. Text blocks are emitted
 * verbatim; assistant tool_use becomes `ASSISTANT called <name>(<json input>)`;
 * tool_result becomes `RESULT[<toolCallId>]: <text>`. Image blocks are SKIPPED
 * (Hermes is DOM-only, no vision).
 */
function serializeMessage(msg: AgentMessage): string[] {
  const lines: string[] = [];
  if (msg.role === "assistant") {
    for (const block of msg.content as AssistantContentBlock[]) {
      if (block.type === "text") {
        lines.push(block.text);
      } else {
        // tool_use
        const tc = block.toolCall;
        lines.push(`ASSISTANT called ${tc.name}(${JSON.stringify(tc.input)})`);
      }
    }
    return lines;
  }
  for (const block of msg.content as UserContentBlock[]) {
    if (block.type === "text") {
      lines.push(block.text);
    } else if (block.type === "tool_result") {
      lines.push(`RESULT[${block.toolCallId}]: ${block.text ?? ""}`);
    }
    // image blocks are skipped (DOM-only path)
  }
  return lines;
}

/**
 * Translate the agent transcript + tool specs into a Hermes { system, prompt }
 * pair. Exposed for unit testing the ReAct rendering without a transport.
 *
 * The system prompt explains the DOM-only browser drive (no screenshots), lists
 * each tool, and pins the strict one-JSON-object output contract. The prompt is
 * the serialized transcript.
 */
export function buildHermesPrompt(
  messages: AgentMessage[],
  tools: ToolSpec[],
): { system: string; prompt: string } {
  const toolLines = tools.map(describeTool).join("\n");
  const system =
    "You are an autonomous web agent that drives a real browser to accomplish a " +
    "goal. You act DOM-only: you never see screenshots, so read the page text and " +
    "the interactive elements provided in the transcript, and target elements by " +
    "ref/selector/role/text rather than coordinates.\n\n" +
    "Available tools:\n" +
    toolLines +
    "\n\n" +
    "Reply with EXACTLY ONE JSON object and NOTHING else. Either " +
    '{"tool":"<name>","input":{...}} to call one tool, or ' +
    '{"finish":true,"answer":<any>} to end the run with your final answer. ' +
    "Do not include prose, explanations, or markdown fences around the JSON.";

  const prompt = messages.flatMap(serializeMessage).join("\n");
  return { system, prompt };
}

/** Strip surrounding ```/```json code fences from a raw model reply. */
function stripFences(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("```")) {
    return trimmed;
  }
  // drop the opening fence line (``` or ```json) and any trailing fence
  const withoutOpen = trimmed.replace(/^```[^\n]*\n?/, "");
  return withoutOpen.replace(/\n?```\s*$/, "").trim();
}

/**
 * Parse a raw Hermes reply into a discriminated action. Strips code fences, then
 * JSON.parses:
 *  - `finish === true`            -> { kind:"finish", answer }
 *  - `tool` is a valid ToolType   -> { kind:"tool", name, input: input ?? {} }
 *  - anything else (parse error,
 *    unknown tool, unexpected shape) -> { kind:"text", text: raw }
 *
 * Exposed for unit testing. Never throws.
 */
export function parseHermesAction(
  raw: string,
):
  | { kind: "tool"; name: ToolType; input: unknown }
  | { kind: "finish"; answer: unknown }
  | { kind: "text"; text: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFences(raw));
  } catch {
    return { kind: "text", text: raw };
  }

  if (parsed !== null && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (obj.finish === true) {
      return { kind: "finish", answer: obj.answer };
    }
    if (typeof obj.tool === "string" && isToolType(obj.tool)) {
      return { kind: "tool", name: obj.tool, input: obj.input ?? {} };
    }
  }

  return { kind: "text", text: raw };
}

/**
 * Construct an AgentModel backed by a Hermes single-shot TEXT endpoint (or an
 * injected transport). Emulates tool-use via the ReAct-over-text shim above.
 *
 * usdCost is always 0: Hermes is flat-cost / OAuth, so there is no per-token
 * spend to feed the Guard budget (intentional).
 */
export function createHermesAgentModel(
  opts: CreateHermesAgentModelOptions,
): AgentModel {
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  const transport: HermesTransport =
    opts.transport ?? makeHttpTransport(opts.baseUrl, opts.token, maxTokens);

  // Deterministic synthetic tool-call ids: hc-1, hc-2, ... closed over this
  // model instance (no Math.random / Date, so ids are reproducible in tests).
  let counter = 0;

  return {
    async step(messages: AgentMessage[], tools: ToolSpec[]): Promise<AssistantTurn> {
      const body = buildHermesPrompt(messages, tools);
      const raw = await transport({ ...body, model: opts.model });
      const action = parseHermesAction(raw);

      if (action.kind === "finish") {
        const text =
          typeof action.answer === "string"
            ? action.answer
            : JSON.stringify(action.answer);
        return { text, toolCalls: [], stopReason: "end_turn", usdCost: 0 };
      }

      if (action.kind === "tool") {
        counter += 1;
        const call: ToolCall = {
          id: `hc-${counter}`,
          name: action.name,
          input: action.input,
        };
        return { text: "", toolCalls: [call], stopReason: "tool_use", usdCost: 0 };
      }

      // plain text — model neither called a tool nor finished cleanly
      return { text: action.text, toolCalls: [], stopReason: "end_turn", usdCost: 0 };
    },
  };
}

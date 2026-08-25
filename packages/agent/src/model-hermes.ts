/**
 * @hypercrawl/agent — model-hermes.ts.
 *
 * createHermesAgentModel builds an AgentModel over a Hermes single-shot TEXT
 * endpoint. Hermes has NO native tool-calling and NO vision, so the multi-turn
 * tool-use loop is emulated with a ReAct-over-text shim: each step we render the
 * transcript + tool list into one prompt, ask for EXACTLY ONE JSON action, and
 * parse it back into a synthetic ToolCall.
 *
 * ENDING A RUN: the agent loop (loop.ts) terminates ONLY on a `finish` TOOL call.
 * So the shim asks the model to end via `{"tool":"finish","input":{"data":...}}`,
 * which parses to a real `finish` ToolCall like any other tool. A bare
 * `{"finish":true,"answer":...}` (the model's older habit, and what earlier
 * prompt copy asked for) is REMAPPED to the same finish ToolCall — otherwise it
 * produced no tool call and spun the loop to max_steps, returning no data (F6).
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
  /** Base URL of the Hermes gateway. The path depends on `apiShape`. */
  baseUrl: string;
  /**
   * Which HTTP shape this Hermes speaks. Defaults to "native"
   * (`POST /llm/generate`); "openai" targets `POST /v1/chat/completions`,
   * which is the only API R2H OS's Hermes exposes.
   */
  apiShape?: HermesApiShape;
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
 * Which HTTP shape a Hermes speaks.
 *
 * "native" is Hermes's own `POST /llm/generate` taking `{system, prompt}` and
 * answering `{text}`. "openai" is the OpenAI-compatible
 * `POST /v1/chat/completions` taking a `messages` array and answering
 * `{choices:[{message:{content}}]}`.
 *
 * Both exist in the wild. R2H OS serves its Hermes through the OpenAI-shaped
 * API only: `/llm/generate` there is a 404, so an agent pointed at it produced
 * an empty completion on every step and the run died with no explanation.
 * Default stays "native" so nothing that works today changes.
 */
export type HermesApiShape = "native" | "openai";

/**
 * Build the default HTTP transport for the given API shape, with the Bearer
 * token when one is present.
 *
 * A non-2xx THROWS. It used to read the body regardless and return `""` for
 * anything it could not find text in, so a 404 from the wrong path, a 401 from
 * a stale token and a genuinely empty completion were the same event: an empty
 * string, an unparseable action, and a run that stopped with no reason. The
 * status and a slice of the body are worth more than a tidy fallback.
 */
function makeHttpTransport(
  baseUrl: string,
  token: string | undefined,
  maxTokens: number,
  shape: HermesApiShape = "native",
): HermesTransport {
  const root = baseUrl.replace(/\/+$/, "");
  return async (body) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }

    const url =
      shape === "openai" ? `${root}/v1/chat/completions` : `${root}/llm/generate`;
    const payload =
      shape === "openai"
        ? {
            model: body.model,
            messages: [
              ...(body.system ? [{ role: "system", content: body.system }] : []),
              { role: "user", content: body.prompt },
            ],
            max_tokens: maxTokens,
          }
        : { ...body, maxTokens };

    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(
        `hermes ${res.status} from ${url}${detail ? `: ${detail}` : ""}` +
          (res.status === 404 && shape === "native"
            ? ' — this Hermes may speak the OpenAI shape; set HERMES_LLM_API=openai'
            : ""),
      );
    }

    const json = (await res.json()) as {
      text?: unknown;
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    if (shape === "openai") {
      const content = json.choices?.[0]?.message?.content;
      return typeof content === "string" ? content : "";
    }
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
    "Reply with EXACTLY ONE JSON object and NOTHING else: " +
    '{"tool":"<name>","input":{...}} to call one tool. ' +
    "To END the run, call the finish tool with your final answer: " +
    '{"tool":"finish","input":{"data":<your final answer>}}. ' +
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
  // Multi-line fenced block: the opening fence's info string runs to the first
  // newline and the body starts on the next line. Drop that info line, then a
  // trailing fence anchored to the END — so an inline ``` inside a JSON string
  // value is preserved (only a ``` at the very end can be the real closing
  // delimiter).
  if (trimmed.includes("\n")) {
    const withoutOpen = trimmed.replace(/^```[^\n]*\n/, "");
    return withoutOpen.replace(/\n?```\s*$/, "").trim();
  }
  // Compact single-line fence, e.g. ```{"tool":"finish"}``` (no newline). The old
  // opening strip's `[^\n]*` greedily ate the whole line — body included — leaving
  // "" so JSON.parse failed and the entire action was lost (F6). Drop only the
  // leading ``` + optional alnum language tag and the trailing ```.
  return trimmed.replace(/^```[a-zA-Z0-9]*/, "").replace(/```$/, "").trim();
}

/**
 * Parse a raw Hermes reply into a discriminated action. Strips code fences, then
 * JSON.parses:
 *  - `tool` is a valid ToolType     -> { kind:"tool", name, input: input ?? {} }
 *    (this includes {"tool":"finish","input":{"data":...}})
 *  - legacy `finish === true`       -> { kind:"tool", name:"finish",
 *                                        input:{ data: answer } }  (F6 remap)
 *  - anything else (parse error,
 *    unknown tool, unexpected shape) -> { kind:"text", text: raw }
 *
 * There is deliberately NO `kind:"finish"`: finishing is a `finish` TOOL call so
 * the agent loop (which terminates ONLY on a finish tool call) actually
 * finalizes instead of spinning to max_steps. Exposed for unit testing. Never
 * throws.
 */
export function parseHermesAction(
  raw: string,
):
  | { kind: "tool"; name: ToolType; input: unknown }
  | { kind: "text"; text: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFences(raw));
  } catch {
    return { kind: "text", text: raw };
  }

  if (parsed !== null && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    // Canonical shape: {"tool":"<name>","input":{...}} — also {"tool":"finish",…}.
    if (typeof obj.tool === "string" && isToolType(obj.tool)) {
      return { kind: "tool", name: obj.tool, input: obj.input ?? {} };
    }
    // Legacy finish shape: {"finish":true,"answer":<any>} → remap to a real
    // finish tool call. A bare {finish:true} used to emit no tool call, so the
    // loop never finalized and spun to max_steps with no data (F6).
    if (obj.finish === true) {
      return { kind: "tool", name: "finish", input: { data: obj.answer ?? null } };
    }
  }

  return { kind: "text", text: raw };
}

/**
 * Construct an AgentModel backed by a Hermes single-shot TEXT endpoint (or an
 * injected transport). Emulates tool-use via the ReAct-over-text shim above.
 *
 * usdCost is always 0: Hermes is flat-cost / OAuth, so there is no per-token
 * spend. NOTE (F2): pricing this rung at $0 makes a cost ledger blind to the
 * scarcest resource (single-shot Hermes, MAX_CONCURRENCY=2). The fix — a nonzero
 * slot-seconds cost — belongs with the two-axis budget in the capability-ladder
 * work (T3), not here; leaving it 0 keeps this hotfix behavior-neutral.
 */
export function createHermesAgentModel(
  opts: CreateHermesAgentModelOptions,
): AgentModel {
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  const transport: HermesTransport =
    opts.transport ??
    makeHttpTransport(opts.baseUrl, opts.token, maxTokens, opts.apiShape ?? "native");

  // Deterministic synthetic tool-call ids: hc-1, hc-2, ... closed over this
  // model instance (no Math.random / Date, so ids are reproducible in tests).
  let counter = 0;

  return {
    async step(messages: AgentMessage[], tools: ToolSpec[]): Promise<AssistantTurn> {
      const body = buildHermesPrompt(messages, tools);
      const raw = await transport({ ...body, model: opts.model });
      const action = parseHermesAction(raw);

      if (action.kind === "tool") {
        // Every action — including `finish` — is a real ToolCall. The loop
        // terminates on a `finish` tool call; nothing else ends the run.
        counter += 1;
        const call: ToolCall = {
          id: `hc-${counter}`,
          name: action.name,
          input: action.input,
        };
        return { text: "", toolCalls: [call], stopReason: "tool_use", usdCost: 0 };
      }

      // Plain text — the model neither called a tool nor finished. Surface it as
      // an end_turn text turn; the loop echoes it and re-prompts. The ONLY
      // terminator is a finish tool call, so persistent non-action text runs to
      // max_steps (same as the Anthropic path) — a genuinely stuck model, not
      // the old finish-shape bug (F6).
      return { text: action.text, toolCalls: [], stopReason: "end_turn", usdCost: 0 };
    },
  };
}

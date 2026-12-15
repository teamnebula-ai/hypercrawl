/**
 * @hypercrawl/agent — model.ts.
 *
 * createAnthropicAgentModel builds an AgentModel over the @anthropic-ai/sdk
 * messages API with tools + image blocks, system prompt + tool defs marked for
 * prompt caching. The transport (low-level messages.create fn) is INJECTABLE so
 * model.test.ts runs with a fake — no network.
 */

import Anthropic from "@anthropic-ai/sdk";
import type {
  AgentModel,
  AssistantTurn,
  AgentMessage,
  ToolSpec,
  ToolCall,
  AssistantContentBlock,
  UserContentBlock,
} from "@hypercrawl/browser";
import { UNTRUSTED_CONTENT_RULE } from "@hypercrawl/browser";

/**
 * Low-level transport seam. A function shaped like Anthropic's
 * `client.messages.create` (request in, raw response out). Injected so tests can
 * supply a fake. `params`/return are `unknown` to avoid leaking SDK types across
 * the seam; the impl casts at the boundary.
 */
export type AnthropicTransport = (params: unknown) => Promise<unknown>;

export interface CreateAnthropicAgentModelOptions {
  /** Anthropic API key. Ignored when `transport` is supplied. */
  apiKey?: string;
  /** Model id. Defaults to "claude-sonnet-4-6". */
  model?: string;
  /** Injected low-level create fn (tests pass a fake; prod omits to use the SDK). */
  transport?: AnthropicTransport;
  /** Max output tokens per turn (impl default applied when omitted). */
  maxTokens?: number;
}

const DEFAULT_MODEL = "claude-sonnet-4-6";
const DEFAULT_MAX_TOKENS = 4096;

/**
 * Per-million-token USD prices used to compute self-reported turn cost for the
 * Guard budget. Sonnet-class defaults; intentionally simple (input + output) —
 * cache discounts are ignored so the figure is a conservative upper bound.
 */
const INPUT_USD_PER_MTOK = 3;
const OUTPUT_USD_PER_MTOK = 15;

/**
 * The system prompt anchoring the autonomous browse-and-act loop. Marked with
 * cache_control so it (and the immutable tool defs that follow) hit the prompt
 * cache across the many turns of a single run.
 */
const SYSTEM_PROMPT =
  "You are an autonomous web agent that drives a real browser to accomplish a " +
  "goal. Each step you receive a screenshot of the current page and may call " +
  "read_page to get a compact snapshot of interactive elements with stable refs " +
  "plus the page markdown. Prefer acting by ref (most robust), then selector or " +
  "role+text, and only fall back to x/y coordinates when nothing else works. Use " +
  "only the tools you are allowed: some runs are read-only, and mutating actions " +
  "(type, click, key) are only for goals that require interacting with the page. " +
  "Take one or a few well-grounded actions per turn, re-read the page after " +
  "meaningful changes, and call finish with your final structured answer when the " +
  "goal is met. Stay within the allowed domains and actions; refused calls return " +
  "an error you should adapt to rather than retrying blindly. Leaving the allowed " +
  "domains ends the run. " +
  UNTRUSTED_CONTENT_RULE;

const EPHEMERAL = { type: "ephemeral" as const };

/** Map an assistant-role AgentMessage content block to an SDK content block param. */
function mapAssistantBlock(block: AssistantContentBlock): unknown {
  if (block.type === "text") {
    return { type: "text", text: block.text };
  }
  // tool_use
  const tc = block.toolCall;
  return { type: "tool_use", id: tc.id, name: tc.name, input: tc.input };
}

/** Map a user-role AgentMessage content block to an SDK content block param. */
function mapUserBlock(block: UserContentBlock): unknown {
  if (block.type === "text") {
    return { type: "text", text: block.text };
  }
  if (block.type === "image") {
    return { type: "image", source: block.source };
  }
  // tool_result — fold optional text + optional image into the content array
  const content: unknown[] = [];
  if (typeof block.text === "string") {
    content.push({ type: "text", text: block.text });
  }
  if (block.image) {
    content.push({ type: "image", source: block.image.source });
  }
  return {
    type: "tool_result",
    tool_use_id: block.toolCallId,
    content,
    ...(block.isError ? { is_error: true } : {}),
  };
}

/** Map one AgentMessage to an SDK MessageParam. */
function mapMessage(msg: AgentMessage): unknown {
  if (msg.role === "assistant") {
    return {
      role: "assistant",
      content: (msg.content as AssistantContentBlock[]).map(mapAssistantBlock),
    };
  }
  return {
    role: "user",
    content: (msg.content as UserContentBlock[]).map(mapUserBlock),
  };
}

/**
 * Translate the agent transcript + tool specs into Anthropic request params.
 * Exposed for unit testing the message/tool/image-block + cache-control mapping
 * without a transport. Returns the request object passed to the transport.
 *
 * Caching: the system prompt is sent as a single text block with cache_control,
 * and the LAST tool def carries cache_control — caching everything up to and
 * including the (immutable) tool definitions, which is the stable prefix of the
 * conversation across a run's many turns.
 */
export function buildAnthropicRequest(
  messages: AgentMessage[],
  tools: ToolSpec[],
  model: string,
  maxTokens: number,
): unknown {
  const sdkTools = tools.map((t, i) => {
    const base = {
      name: t.name,
      description: t.description,
      input_schema: t.input_schema,
    };
    return i === tools.length - 1
      ? { ...base, cache_control: EPHEMERAL }
      : base;
  });

  return {
    model,
    max_tokens: maxTokens,
    system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: EPHEMERAL }],
    tools: sdkTools,
    messages: messages.map(mapMessage),
  };
}

/** Normalize an SDK stop_reason (or null) into our string stop reason. */
function normalizeStopReason(stop: unknown): string {
  return typeof stop === "string" && stop.length > 0 ? stop : "end_turn";
}

/** Compute a conservative USD cost from token usage. */
function computeUsdCost(inputTokens: number, outputTokens: number): number {
  return (
    (inputTokens / 1_000_000) * INPUT_USD_PER_MTOK +
    (outputTokens / 1_000_000) * OUTPUT_USD_PER_MTOK
  );
}

/** Translate a raw Anthropic response into an AssistantTurn (text + toolCalls + cost). */
export function parseAnthropicResponse(raw: unknown): AssistantTurn {
  const r = raw as {
    content?: Array<Record<string, unknown>>;
    stop_reason?: unknown;
    usage?: { input_tokens?: number; output_tokens?: number };
  };

  const blocks = Array.isArray(r.content) ? r.content : [];
  const textParts: string[] = [];
  const toolCalls: ToolCall[] = [];

  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: String(block.id),
        name: block.name as ToolCall["name"],
        input: block.input,
      });
    }
  }

  const inputTokens = r.usage?.input_tokens ?? 0;
  const outputTokens = r.usage?.output_tokens ?? 0;

  return {
    text: textParts.join(""),
    toolCalls,
    stopReason: normalizeStopReason(r.stop_reason),
    usdCost: computeUsdCost(inputTokens, outputTokens),
    usage: { inputTokens, outputTokens },
  };
}

/** Construct an AgentModel backed by Anthropic Messages API (or an injected transport). */
export function createAnthropicAgentModel(
  opts: CreateAnthropicAgentModelOptions,
): AgentModel {
  const model = opts.model ?? DEFAULT_MODEL;
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;

  const transport: AnthropicTransport =
    opts.transport ??
    ((params: unknown) => {
      const client = new Anthropic({ apiKey: opts.apiKey });
      return client.messages.create(
        params as Parameters<typeof client.messages.create>[0],
      ) as Promise<unknown>;
    });

  return {
    async step(messages: AgentMessage[], tools: ToolSpec[]): Promise<AssistantTurn> {
      const req = buildAnthropicRequest(messages, tools, model, maxTokens);
      const raw = await transport(req);
      return parseAnthropicResponse(raw);
    },
  };
}

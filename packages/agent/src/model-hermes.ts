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
} from "@hypercrawl/browser";
import { UNTRUSTED_CONTENT_RULE } from "@hypercrawl/browser";
import { isToolType, type ToolType } from "@hypercrawl/browser";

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
  /** Retries after the first attempt for TRANSIENT failures only. Default 2. */
  retries?: number;
  /** Per-attempt timeout. `fetch` has none, so a hung socket would hang the tier. */
  timeoutMs?: number;
}

const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_RETRIES = 2;
const DEFAULT_TIMEOUT_MS = 60_000;
/** First backoff step; doubles per attempt. Deliberately small — see below. */
const BACKOFF_BASE_MS = 250;

/**
 * Is this failure worth another attempt?
 *
 * YES for a thrown fetch (DNS failure, connection reset, timeout) and for 429 /
 * 5xx. The motivating incident was exactly this: a tunnelled endpoint hostname
 * intermittently returned NXDOMAIN (`curl_exit=6`) while general DNS was
 * healthy, and a single miss failed the whole DOM-agent tier.
 *
 * NO for other 4xx. A 401 from a bad bearer token or a 400 from a malformed body
 * will not fix itself, and retrying converts a clear, immediate error into a
 * slow one — while delaying the failover to Anthropic that should happen instead.
 */
function isRetryable(status: number | null): boolean {
  if (status === null) return true; // threw: network/DNS/timeout
  return status === 429 || status >= 500;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
 * Drops trailing "/" from a base URL. A loop, not `replace(/\/+$/, "")`: that
 * regex backtracks quadratically on a long run of slashes that is not at the
 * end, and the base URL comes from config the caller controls (CodeQL
 * js/polynomial-redos).
 */
function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end--;
  return url.slice(0, end);
}

/**
 * Build the default HTTP transport for the given API shape, with the Bearer
 * token when one is present.
 *
 * A non-2xx THROWS. It used to read the body regardless and return `""` for
 * anything it could not find text in, so a 404 from the wrong path, a 401 from
 * a stale token and a genuinely empty completion were the same event: an empty
 * string, an unparseable action, and a run that stopped with no reason. The
 * status and a slice of the body are worth more than a tidy fallback.
 *
 * Retries transient failures with exponential backoff plus jitter. Backoff is
 * kept SMALL on purpose: when the provider is `auto`, a genuinely dead Hermes
 * should fail over to Anthropic quickly, and every millisecond spent retrying is
 * a millisecond the fallback is not serving. This exists to absorb a blip, not
 * to wait out an outage.
 *
 * Jitter matters because the agent loop issues many sequential steps; without it
 * a shared upstream hiccup would resynchronise every retry into the same spike.
 *
 * A 404 on the native path is NOT retryable and never was — it is the wrong URL,
 * not a blip — so the shape hint below fires immediately instead of after the
 * backoff budget.
 */
function unreachableError(url: string, err: Error): Error {
  const cause = (err as { cause?: { code?: unknown } }).cause;
  const code = typeof cause?.code === "string" ? ` (${cause.code})` : "";
  return new Error(`hermes unreachable at ${url}: ${err.message}${code}`, { cause: err });
}

function makeHttpTransport(
  baseUrl: string,
  token: string | undefined,
  maxTokens: number,
  retries: number,
  timeoutMs: number,
  shape: HermesApiShape = "native",
): HermesTransport {
  const root = stripTrailingSlashes(baseUrl);
  return async (body) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }

    const url =
      shape === "openai" ? `${root}/v1/chat/completions` : `${root}/llm/generate`;
    const payload = JSON.stringify(
      shape === "openai"
        ? {
            model: body.model,
            messages: [
              ...(body.system ? [{ role: "system", content: body.system }] : []),
              { role: "user", content: body.prompt },
            ],
            max_tokens: maxTokens,
          }
        : { ...body, maxTokens },
    );
    let lastErr: Error | null = null;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      let status: number | null = null;
      try {
        const res = await fetch(url, {
          method: "POST",
          headers,
          body: payload,
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = res.status;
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
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        // fetch itself threw (DNS, refused, TLS, timeout): no HTTP status. Name the
        // URL and the network cause so a dead shim isn't a bare "fetch failed".
        if (status === null) lastErr = unreachableError(url, lastErr);
        // A non-retryable status, or the last attempt: give up now so the caller
        // (and the failover wrapper) sees the real error without further delay.
        if (!isRetryable(status) || attempt === retries) throw lastErr;
        const backoff = BACKOFF_BASE_MS * 2 ** attempt;
        await sleep(backoff + Math.floor(Math.random() * backoff));
      }
    }
    // Unreachable: the loop either returns or throws.
    throw lastErr ?? new Error("hermes transport failed");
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
    "ref/selector/role/text rather than coordinates. " +
    UNTRUSTED_CONTENT_RULE +
    "\n\n" +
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
  const whole = toAction(tryParse(stripFences(raw)));
  if (whole) return whole;
  // Some models (Grok, since the shim made it primary) write a sentence before
  // or after the JSON call. Take the LAST embedded object that is a valid
  // action, so prose quoting the format earlier does not win.
  const candidates = jsonObjectSpans(raw);
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const action = toAction(tryParse(candidates[i]!));
    if (action) return action;
  }
  return { kind: "text", text: raw };
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toAction(parsed: unknown): { kind: "tool"; name: ToolType; input: unknown } | null {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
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
  return null;
}

/**
 * Every top-level balanced `{...}` span in `text`, in order. Braces inside JSON
 * strings (with escapes) do not count, so a value like "a {b}" stays intact.
 */
function jsonObjectSpans(text: string): string[] {
  const spans: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"' && depth > 0) inString = true;
    else if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0) spans.push(text.slice(start, i + 1));
    }
  }
  return spans;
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
    makeHttpTransport(
      opts.baseUrl,
      opts.token,
      maxTokens,
      opts.retries ?? DEFAULT_RETRIES,
      opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      opts.apiShape ?? "native",
    );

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

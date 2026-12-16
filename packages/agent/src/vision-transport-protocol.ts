/**
 * @hypercrawl/agent — vision-transport-protocol.ts.
 *
 * The screenshot->action protocol shared by every NON-Anthropic vision
 * transport. Anthropic's own computer-use beta speaks this natively; a plain
 * text+vision backend does not, so the transport has to SPEAK the protocol
 * itself: render one step into a prompt, demand exactly one JSON object back,
 * and fabricate the Anthropic-shaped response the vision loop's parseTurnSafe
 * expects.
 *
 * That logic was written for the local Claude Code CLI
 * (vision-transport-claude-cli.ts) and is identical for every other backend —
 * only "how do I get text back for this prompt + screenshot" differs. It lives
 * here so a second backend is a `generate` function and nothing else; a fix to
 * the action vocabulary or the retry rule lands once for all of them.
 *
 * Per invocation:
 *
 *   1. From the request's message transcript, take the goal (first user text),
 *      the LATEST screenshot (scanning content blocks from the end — the loop
 *      appends one per tool_result), and the recent action history.
 *   2. Hand prompt + system + screenshot to `generate`.
 *   3. Require EXACTLY one JSON object back: either a computer action from the
 *      dispatcher's own vocabulary, or {"done": true, "summary": ...}.
 *   4. Fabricate the Anthropic-shaped response: a `computer` tool_use block
 *      (stop_reason "tool_use") or a text block (stop_reason "end_turn").
 *
 * One retry on an unparseable reply, with the failure quoted back to the model,
 * then a hard throw — a transport error propagates and fails the rung loudly,
 * which beats a loop spinning on garbage to maxSteps.
 *
 * COST ACCOUNTING CAVEAT: these backends are flat-rate and report no token
 * usage, so usage comes back zeroed and the loop's maxUsd guard never trips.
 * maxSteps is the effective guard; callers relying on budget enforcement must
 * set it accordingly.
 */

import { soleEmbeddedObject } from "./json-object-spans.js";
import { COMPUTER_TOOL_NAME } from "./vision-driver.js";
import type { ComputerUseTransport } from "./vision-loop.js";

/**
 * The one thing a backend must supply: turn a rendered step into raw reply
 * text. `imageB64` is the current screenshot (base64 PNG) or null on the first
 * turn, before the loop has taken one.
 *
 * The prompt tells the model to read the screenshot at `./screenshot.png`, so a
 * backend that receives `imageB64` MUST materialize it under that name in the
 * model's working directory. Both shipped backends do: the CLI transport writes
 * a temp file, and the Hermes shim writes one server-side and scopes the CLI's
 * Read permission to its directory.
 */
export type VisionStepGenerate = (req: {
  system: string;
  prompt: string;
  imageB64: string | null;
}) => Promise<string>;

export interface CreateProtocolComputerUseTransportOptions {
  /** Backend seam: rendered step in, raw reply text out. */
  generate: VisionStepGenerate;
  /** Short backend name used in thrown errors, e.g. "claude CLI". */
  label: string;
  /** Prefix for fabricated tool_use ids. Defaults to `label`. */
  idPrefix?: string;
}

/** How many prior actions to replay as context. Enough to avoid loops, small
 *  enough that the prompt stays dominated by the current screenshot. */
const HISTORY_WINDOW = 8;

const ALLOWED_ACTIONS = new Set([
  "screenshot",
  "mouse_move",
  "left_click",
  "right_click",
  "middle_click",
  "double_click",
  "left_click_drag",
  "type",
  "key",
  "scroll",
  "wait",
]);

type Block = {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
  source?: { data?: string };
  content?: Block[];
};
type Msg = { role?: string; content?: unknown };

/** Latest base64 PNG in the transcript, scanning content blocks from the end. */
export function latestScreenshot(messages: Msg[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const content = messages[i]?.content;
    if (!Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j -= 1) {
      const b = content[j] as Block;
      if (b?.type === "image" && b.source?.data) return b.source.data;
      if (b?.type === "tool_result" && Array.isArray(b.content)) {
        for (let k = b.content.length - 1; k >= 0; k -= 1) {
          const inner = b.content[k];
          if (inner?.type === "image" && inner.source?.data) return inner.source.data;
        }
      }
    }
  }
  return null;
}

export function goalText(messages: Msg[]): string {
  const first = messages.find((m) => m.role === "user");
  if (!first || !Array.isArray(first.content)) return "";
  return (first.content as Block[])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

export function recentActions(messages: Msg[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const b of m.content as Block[]) {
      if (b.type === "tool_use" && b.name === COMPUTER_TOOL_NAME) {
        out.push(JSON.stringify(b.input));
      }
    }
  }
  return out.slice(-HISTORY_WINDOW);
}

/** Strip surrounding ```/```json fences from a raw model reply. */
export function stripFences(raw: string): string {
  const t = raw.trim();
  if (!t.startsWith("```")) return t;
  if (t.includes("\n")) return t.replace(/^```[^\n]*\n/, "").replace(/\n?```\s*$/, "").trim();
  return t.replace(/^```[a-zA-Z0-9]*/, "").replace(/```$/, "").trim();
}

export function buildSystem(display: { width: number; height: number }): string {
  return (
    "You drive a real web browser toward a goal by looking at screenshots. " +
    `The viewport is ${display.width}x${display.height} pixels; coordinates are [x, y] from the top-left. ` +
    "Each turn you are shown the goal, your previous actions, and the CURRENT screenshot as an image file — read it before deciding.\n\n" +
    "Reply with EXACTLY ONE JSON object and NOTHING else. Either one action:\n" +
    '  {"action":"screenshot"}\n' +
    '  {"action":"left_click","coordinate":[x,y]}   (also right_click, middle_click, double_click, mouse_move)\n' +
    '  {"action":"left_click_drag","start_coordinate":[x,y],"coordinate":[x,y]}\n' +
    '  {"action":"type","text":"..."}\n' +
    '  {"action":"key","text":"Return"}   (xdotool-style keys/chords, e.g. "ctrl+a")\n' +
    '  {"action":"scroll","scroll_direction":"down","scroll_amount":3,"coordinate":[x,y]}\n' +
    "or, when the goal is complete (or provably impossible):\n" +
    '  {"done":true,"summary":"<what you found or accomplished, with the data the goal asked for>"}\n' +
    "No prose, no markdown fences."
  );
}

type ProtocolReply =
  | { kind: "action"; input: Record<string, unknown> }
  | { kind: "done"; summary: string }
  | { kind: "bad"; reason: string };

export function parseReply(raw: string): ProtocolReply {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFences(raw));
  } catch {
    // Some models write a sentence around the JSON even when told not to.
    const embedded = soleEmbeddedObject(raw, (value) => {
      const reply = readReply(value);
      return reply.kind === "bad" ? null : reply;
    });
    return embedded ?? { kind: "bad", reason: "not valid JSON" };
  }
  return readReply(parsed);
}

function readReply(parsed: unknown): ProtocolReply {
  if (typeof parsed !== "object" || parsed === null) return { kind: "bad", reason: "not an object" };
  const obj = parsed as Record<string, unknown>;
  if (obj.done === true) return { kind: "done", summary: typeof obj.summary === "string" ? obj.summary : "" };
  if (typeof obj.action === "string" && ALLOWED_ACTIONS.has(obj.action)) {
    return { kind: "action", input: obj };
  }
  return { kind: "bad", reason: `unknown action ${JSON.stringify(obj.action ?? null)}` };
}

/**
 * Build a ComputerUseTransport over any text+vision backend. Display size is
 * read from the request's own computer tool declaration each call, so the
 * transport needs no config that could drift from the loop's.
 */
export function createProtocolComputerUseTransport(
  opts: CreateProtocolComputerUseTransportOptions,
): ComputerUseTransport {
  const { generate, label } = opts;
  const idPrefix = opts.idPrefix ?? label;
  let counter = 0;

  return async (params: unknown) => {
    const p = params as {
      messages?: Msg[];
      tools?: Array<{ display_width_px?: number; display_height_px?: number }>;
    };
    const messages = Array.isArray(p.messages) ? p.messages : [];
    const display = {
      width: p.tools?.[0]?.display_width_px ?? 1280,
      height: p.tools?.[0]?.display_height_px ?? 800,
    };

    const imageB64 = latestScreenshot(messages);
    const system = buildSystem(display);
    const history = recentActions(messages);
    const basePrompt =
      `GOAL:\n${goalText(messages)}\n\n` +
      (history.length ? `YOUR PREVIOUS ACTIONS (oldest first):\n${history.join("\n")}\n\n` : "") +
      (imageB64
        ? `Read the current screenshot at ./screenshot.png, then reply with your single JSON action.`
        : `No screenshot is available yet; your action should be {"action":"screenshot"}.`);

    let raw = await generate({ prompt: basePrompt, system, imageB64 });
    let reply = parseReply(raw);
    if (reply.kind === "bad") {
      raw = await generate({
        prompt:
          basePrompt +
          `\n\nYour previous reply was rejected (${reply.reason}). Reply with EXACTLY one JSON object per the contract.`,
        system,
        imageB64,
      });
      reply = parseReply(raw);
    }
    if (reply.kind === "bad") {
      throw new Error(`${label} (vision): unusable reply after retry (${reply.reason}): ${raw.slice(0, 200)}`);
    }

    if (reply.kind === "done") {
      return {
        content: [{ type: "text", text: reply.summary }],
        stop_reason: "end_turn",
        usage: { input_tokens: 0, output_tokens: 0 },
      };
    }

    counter += 1;
    return {
      content: [
        { type: "tool_use", id: `${idPrefix}-${counter}`, name: COMPUTER_TOOL_NAME, input: reply.input },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 0, output_tokens: 0 },
    };
  };
}

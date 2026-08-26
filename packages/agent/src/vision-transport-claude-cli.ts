/**
 * @hypercrawl/agent — vision-transport-claude-cli.ts.
 *
 * A ComputerUseTransport backed by the local Claude Code CLI instead of
 * `client.beta.messages.create`. Same motivation as model-claude-cli.ts, same
 * auth-shape fact underneath it: this box's CLAUDE_CODE_OAUTH_TOKEN
 * authenticates the CLI but 401s against the raw Messages API, and the vision
 * rung was the last acquire() tier still hard-wired to the raw API — which on
 * hypercrawl-vm means hard-wired to a key that has been invalid for months.
 *
 * The CLI has no computer-use beta, so this transport SPEAKS the protocol
 * itself, one step per invocation:
 *
 *   1. From the request's message transcript, take the goal (first user text),
 *      the LATEST screenshot (scanning content blocks from the end — the loop
 *      appends one per tool_result), and the recent action history.
 *   2. Write the screenshot to a fresh temp dir and invoke `claude -p` with
 *      cwd=that dir and --allowed-tools Read, so the model can read exactly
 *      that one image and nothing else on the host.
 *   3. Require EXACTLY one JSON object back: either a computer action from the
 *      dispatcher's own vocabulary, or {"done": true, "summary": ...}.
 *   4. Fabricate the Anthropic-shaped response parseTurnSafe expects: a
 *      `computer` tool_use block (stop_reason "tool_use") or a text block
 *      (stop_reason "end_turn").
 *
 * One retry on an unparseable reply, with the failure quoted back to the
 * model, then a hard throw — a transport error propagates and fails the rung
 * loudly, which beats a loop spinning on garbage to maxSteps.
 *
 * COST ACCOUNTING CAVEAT: the CLI is flat-rate and reports no token usage, so
 * usage comes back zeroed and the loop's maxUsd guard never trips on this
 * transport. maxSteps is the effective guard; callers relying on budget
 * enforcement must set it accordingly.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPUTER_TOOL_NAME } from "./vision-driver.js";
import type { ComputerUseTransport } from "./vision-loop.js";

/** Injectable CLI-exec seam (tests pass a fake; prod spawns the real binary). */
export type ClaudeCliExec = (args: {
  prompt: string;
  system: string;
  imagePath: string | null;
}) => Promise<string>;

export interface CreateClaudeCliComputerUseTransportOptions {
  /** Path or bare name resolved via PATH. Default "claude". */
  bin?: string;
  /** Model id passed as --model. Default "claude-sonnet-5". */
  model?: string;
  /** Per-call timeout. Default 120s — a vision step reads an image. */
  timeoutMs?: number;
  /** Injectable exec seam for tests. */
  exec?: ClaudeCliExec;
}

const DEFAULT_MODEL = "claude-sonnet-5";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 1024 * 1024;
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

type Block = { type?: string; text?: string; name?: string; input?: unknown; source?: { data?: string }; content?: Block[] };
type Msg = { role?: string; content?: unknown };

/** Latest base64 PNG in the transcript, scanning content blocks from the end. */
function latestScreenshot(messages: Msg[]): string | null {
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

function goalText(messages: Msg[]): string {
  const first = messages.find((m) => m.role === "user");
  if (!first || !Array.isArray(first.content)) return "";
  return (first.content as Block[])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function recentActions(messages: Msg[]): string[] {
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

function stripFences(raw: string): string {
  const t = raw.trim();
  if (!t.startsWith("```")) return t;
  if (t.includes("\n")) return t.replace(/^```[^\n]*\n/, "").replace(/\n?```\s*$/, "").trim();
  return t.replace(/^```[a-zA-Z0-9]*/, "").replace(/```$/, "").trim();
}

function buildSystem(display: { width: number; height: number }): string {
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

function makeRealExec(bin: string, model: string, timeoutMs: number): ClaudeCliExec {
  return ({ prompt, system, imagePath }) =>
    new Promise<string>((resolve, reject) => {
      const args = ["-p", prompt, "--model", model, "--system-prompt", system];
      // The image is read by the CLI's own Read tool; scope it to the temp dir
      // via cwd + an explicit allowlist so this grants access to that one
      // directory and nothing else on the host.
      if (imagePath) args.push("--allowed-tools", "Read");
      execFile(
        bin,
        args,
        {
          timeout: timeoutMs,
          maxBuffer: MAX_BUFFER,
          cwd: imagePath ? join(imagePath, "..") : undefined,
        },
        (err, stdout, stderr) => {
          if (err) {
            const tail = (stderr || stdout || "").trim().slice(-400);
            reject(new Error(`claude CLI (vision) failed: ${err.message}${tail ? ` (${tail})` : ""}`));
            return;
          }
          const out = stdout.trim();
          if (!out) {
            reject(new Error("claude CLI (vision) returned empty output"));
            return;
          }
          resolve(out);
        },
      );
    });
}

function parseReply(raw: string):
  | { kind: "action"; input: Record<string, unknown> }
  | { kind: "done"; summary: string }
  | { kind: "bad"; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFences(raw));
  } catch {
    return { kind: "bad", reason: "not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null) return { kind: "bad", reason: "not an object" };
  const obj = parsed as Record<string, unknown>;
  if (obj.done === true) return { kind: "done", summary: typeof obj.summary === "string" ? obj.summary : "" };
  if (typeof obj.action === "string" && ALLOWED_ACTIONS.has(obj.action)) {
    return { kind: "action", input: obj };
  }
  return { kind: "bad", reason: `unknown action ${JSON.stringify(obj.action ?? null)}` };
}

/**
 * Build a ComputerUseTransport over the local Claude Code CLI. Display size is
 * read from the request's own computer tool declaration each call, so the
 * transport needs no config that could drift from the loop's.
 */
export function createClaudeCliComputerUseTransport(
  opts: CreateClaudeCliComputerUseTransportOptions = {},
): ComputerUseTransport {
  const exec =
    opts.exec ??
    makeRealExec(opts.bin ?? "claude", opts.model ?? DEFAULT_MODEL, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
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

    const shot = latestScreenshot(messages);
    const dir = shot ? await mkdtemp(join(tmpdir(), "hc-vision-")) : null;
    const imagePath = dir ? join(dir, "screenshot.png") : null;

    try {
      if (dir && imagePath && shot) {
        await writeFile(imagePath, Buffer.from(shot, "base64"));
      }

      const history = recentActions(messages);
      const basePrompt =
        `GOAL:\n${goalText(messages)}\n\n` +
        (history.length ? `YOUR PREVIOUS ACTIONS (oldest first):\n${history.join("\n")}\n\n` : "") +
        (imagePath
          ? `Read the current screenshot at ./screenshot.png, then reply with your single JSON action.`
          : `No screenshot is available yet; your action should be {"action":"screenshot"}.`);

      let raw = await exec({ prompt: basePrompt, system: buildSystem(display), imagePath });
      let reply = parseReply(raw);
      if (reply.kind === "bad") {
        raw = await exec({
          prompt:
            basePrompt +
            `\n\nYour previous reply was rejected (${reply.reason}). Reply with EXACTLY one JSON object per the contract.`,
          system: buildSystem(display),
          imagePath,
        });
        reply = parseReply(raw);
      }
      if (reply.kind === "bad") {
        throw new Error(`claude CLI (vision): unusable reply after retry (${reply.reason}): ${raw.slice(0, 200)}`);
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
          { type: "tool_use", id: `ccv-${counter}`, name: COMPUTER_TOOL_NAME, input: reply.input },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 0, output_tokens: 0 },
      };
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  };
}


// ---------------------------------------------------------------------------
// Raw-API transport (extracted default) + remote-shim transport + failover
// ---------------------------------------------------------------------------

/**
 * The default SDK path as an explicit transport instance, so it can be wrapped
 * in a failover chain. Mirrors vision-loop.ts resolveTransport exactly.
 */
export function createRawApiComputerUseTransport(opts: { apiKey?: string }): ComputerUseTransport {
  return async (params: unknown) => {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const client = new Anthropic({ apiKey: opts.apiKey });
    return client.beta.messages.create(
      params as Parameters<typeof client.beta.messages.create>[0],
    ) as Promise<unknown>;
  };
}

export interface CreateShimComputerUseTransportOptions {
  /** Base URL of a neb-llm-shim (the transport POSTs `${url}/llm/generate`). */
  url: string;
  /** Bearer token for the shim. */
  token?: string;
  /** Model hint forwarded to the shim (its Claude leg picks its own default). */
  model?: string;
  /** Per-call timeout. Default 180s — remote hop + CLI spawn + image read. */
  timeoutMs?: number;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
}

/**
 * A ComputerUseTransport backed by a REMOTE neb-llm-shim's vision-capable
 * /llm/generate (imageB64). Same one-JSON-action protocol as the CLI
 * transport — the difference is only WHERE the Claude CLI runs: on the shim's
 * host instead of this one. In production this is the src-llm-shim on
 * screddy-consult, the universal 2nd backup: a different host, provider, and
 * network path from both the primary and this box.
 */
export function createShimComputerUseTransport(
  opts: CreateShimComputerUseTransportOptions,
): ComputerUseTransport {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 180_000;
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
    const shot = latestScreenshot(messages);
    const history = recentActions(messages);
    const prompt =
      `GOAL:\n${goalText(messages)}\n\n` +
      (history.length ? `YOUR PREVIOUS ACTIONS (oldest first):\n${history.join("\n")}\n\n` : "") +
      (shot
        ? `Read the current screenshot at ./screenshot.png, then reply with your single JSON action.`
        : `No screenshot is available yet; your action should be {"action":"screenshot"}.`);

    const call = async (extra: string): Promise<string> => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      const res = await fetchImpl(`${opts.url}/llm/generate`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          system: buildSystem(display),
          prompt: prompt + extra,
          ...(opts.model ? { model: opts.model } : {}),
          ...(shot ? { imageB64: shot } : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`shim vision leg: HTTP ${res.status}`);
      const json = (await res.json()) as { text?: unknown };
      if (typeof json.text !== "string" || !json.text) {
        throw new Error("shim vision leg: empty text");
      }
      return json.text;
    };

    let raw = await call("");
    let reply = parseReply(raw);
    if (reply.kind === "bad") {
      raw = await call(
        `\n\nYour previous reply was rejected (${reply.reason}). Reply with EXACTLY one JSON object per the contract.`,
      );
      reply = parseReply(raw);
    }
    if (reply.kind === "bad") {
      throw new Error(`shim vision leg: unusable reply after retry (${reply.reason}): ${raw.slice(0, 200)}`);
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
      content: [{ type: "tool_use", id: `shv-${counter}`, name: COMPUTER_TOOL_NAME, input: reply.input }],
      stop_reason: "tool_use",
      usage: { input_tokens: 0, output_tokens: 0 },
    };
  };
}

/**
 * Failover for vision transports, mirroring model-failover.ts semantics: latch
 * after the first primary throw (a multi-step vision run must not re-pay a
 * dead leg's timeout every step), and rethrow the PRIMARY's error when both
 * legs are down — it names the backend the operator actually configured.
 */
export function createFailoverComputerUseTransport(cfg: {
  primary: ComputerUseTransport;
  fallback: ComputerUseTransport;
  onFailover?: (error: unknown) => void;
}): ComputerUseTransport {
  let primaryDown = false;
  return async (params: unknown) => {
    if (primaryDown) return cfg.fallback(params);
    try {
      return await cfg.primary(params);
    } catch (primaryError) {
      primaryDown = true;
      cfg.onFailover?.(primaryError);
      try {
        return await cfg.fallback(params);
      } catch {
        throw primaryError;
      }
    }
  };
}

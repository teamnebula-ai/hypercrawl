/**
 * @hypercrawl/agent — model-claude-cli.ts.
 *
 * An AgentModel backed by the local Claude Code CLI (`claude -p`), NOT the
 * Anthropic Messages API. This exists specifically because the two auth shapes
 * are not interchangeable: a `CLAUDE_CODE_OAUTH_TOKEN` (sk-ant-oat01-...)
 * authenticates the CLI but 401s against the raw Messages API, so a box that has
 * a working Claude Code login has NO way to back `createAnthropicAgentModel`
 * (model.ts) without also holding a separate sk-ant-api03-... API key.
 *
 * the production host already has exactly that: `claude` installed and
 * CLAUDE_CODE_OAUTH_TOKEN present in the service's own environment (put there
 * for a generation shim's Claude fallback leg). This module lets the SAME
 * credential also back the in-process `auto` failover in provider.ts, with no
 * second secret, no network hop, and no shim — spawning the CLI as a local
 * subprocess in the same process that would otherwise call Anthropic directly.
 *
 * PORTABILITY CAVEAT: unlike the API-key path, this only works on a host where
 * `claude` is installed and already authenticated. That is true of
 * the production host today; it would NOT be true of an arbitrary new deploy target
 * without repeating that setup.
 *
 * Reuses buildHermesPrompt/parseHermesAction from model-hermes.ts rather than
 * reimplementing the transcript-render + JSON-tool-call contract: this backend
 * has no native tool-use channel any more than Hermes does, so the same
 * "reply with exactly one JSON object" protocol applies unchanged.
 */

import { execFile } from "node:child_process";
import type { AgentModel, AgentMessage, AssistantTurn, ToolCall, ToolSpec } from "./types.js";
import { buildHermesPrompt, parseHermesAction } from "./model-hermes.js";

/** Same transport seam shape as HermesTransport, for the same testing reason. */
export type ClaudeCliTransport = (body: {
  system: string;
  prompt: string;
  model?: string;
}) => Promise<string>;

export interface CreateClaudeCliAgentModelOptions {
  /** Path or bare name resolved via PATH. Default "claude". */
  bin?: string;
  /** Model id passed as --model. Default "claude-sonnet-5". */
  model?: string;
  /** Injected transport (tests pass a fake; prod omits to spawn the real CLI). */
  transport?: ClaudeCliTransport;
  /** Per-call timeout. execFile has no default, so a hung CLI would hang the tier. */
  timeoutMs?: number;
}

const DEFAULT_MODEL = "claude-sonnet-5";
const DEFAULT_TIMEOUT_MS = 60_000;
/** 1MB. execFile buffers the whole stdout; a runaway reply must not OOM the host. */
const MAX_BUFFER = 1024 * 1024;

/**
 * Build the default CLI transport: spawn `claude -p <prompt> --model <model>
 * --system-prompt <system>` via execFile (argv array, never a shell) and return
 * stdout.
 *
 * `--system-prompt` is Claude's native system channel — use it, don't fold
 * system text into the prompt. A generation shim hit this exact bug: folding
 * produces a labelled "[SYSTEM INSTRUCTIONS]" block inside user content, which
 * is indistinguishable from a prompt injection, and Claude correctly refuses it
 * instead of complying. This transport is a sibling of that shim's call_claude()
 * for exactly this reason, ported here to avoid an HTTP hop this host doesn't
 * need.
 *
 * No internal retry loop. Unlike the Hermes HTTP transport, there is no observed
 * flaky-network failure mode motivating one here (this is a local subprocess,
 * not a call across a Funnel hostname) — and this model is ALREADY the last
 * line: createFailoverAgentModel calls it only after the primary has thrown, and
 * if it also throws, the primary's error is rethrown rather than swallowed. A
 * retry loop here would add complexity with no failure mode in evidence to
 * justify it.
 */
function makeCliTransport(bin: string, model: string, timeoutMs: number): ClaudeCliTransport {
  return (body) =>
    new Promise<string>((resolve, reject) => {
      const args = ["-p", body.prompt, "--model", body.model ?? model];
      const system = body.system.trim();
      if (system) args.push("--system-prompt", system);

      execFile(
        bin,
        args,
        { timeout: timeoutMs, maxBuffer: MAX_BUFFER },
        (err, stdout, stderr) => {
          if (err) {
            const tail = (stderr || stdout || "").trim().slice(-400);
            reject(new Error(`claude CLI failed: ${err.message}${tail ? ` (${tail})` : ""}`));
            return;
          }
          const out = stdout.trim();
          if (!out) {
            reject(new Error("claude CLI returned empty output"));
            return;
          }
          resolve(out);
        },
      );
    });
}

/**
 * Build an AgentModel over the local Claude Code CLI. Same ReAct-over-text
 * contract as model-hermes.ts (JSON-object tool calls, "hc-N"-style synthetic
 * ids scoped to the tool-use path so both backends are interchangeable to
 * everything above this seam).
 */
export function createClaudeCliAgentModel(
  opts: CreateClaudeCliAgentModelOptions = {},
): AgentModel {
  const model = opts.model ?? DEFAULT_MODEL;
  const transport: ClaudeCliTransport =
    opts.transport ?? makeCliTransport(opts.bin ?? "claude", model, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  let counter = 0;

  return {
    async step(messages: AgentMessage[], tools: ToolSpec[]): Promise<AssistantTurn> {
      const body = buildHermesPrompt(messages, tools);
      const raw = await transport({ ...body, model });
      const action = parseHermesAction(raw);

      if (action.kind === "tool") {
        counter += 1;
        const call: ToolCall = { id: `cc-${counter}`, name: action.name, input: action.input };
        return { text: "", toolCalls: [call], stopReason: "tool_use", usdCost: 0 };
      }

      return { text: action.text, toolCalls: [], stopReason: "end_turn", usdCost: 0 };
    },
  };
}

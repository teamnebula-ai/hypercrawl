/**
 * @hypercrawl/agent — loop.ts.
 *
 * runAgent(config, deps) is the orchestration:
 *   loop {
 *     turn = model.step(messages, tools); record it
 *     for each toolCall:
 *       guard.check -> if denied, append tool_result error (model reacts), continue
 *       else driver.execute -> tool_result (text and/or screenshot image)
 *       if finish() -> validate data vs optional JSON Schema
 *                      (ONE corrective retry on mismatch) -> return AgentResult
 *     if a hard cap tripped -> stop with partial results
 *   }
 * PURE orchestration — no browser/network of its own. loop.test.ts injects a
 * scripted fake AgentModel + fake PageDriver + a REAL Guard.
 */

import type {
  AgentDeps,
  AgentMessage,
  AgentResult,
  AgentRunConfig,
  AssistantContentBlock,
  AssistantTurn,
  DriverResult,
  Guard,
  GuardConfig,
  GuardDecision,
  GuardState,
  ImageBlock,
  PageSnapshot,
  StoppedReason,
  ToolCall,
  ToolResultBlock,
  TranscriptStep,
  UserContentBlock,
} from "./types.js";
import {
  BROWSER_TOOL_SPECS,
  validateToolInput,
  type ToolType,
} from "./tools.js";

// ---------------------------------------------------------------------------
// Minimal JSON Schema validation (sufficient for the caller-supplied result
// schema: type / required / properties / nested objects + arrays). Dependency
// free so the loop stays self-contained and testable.
// ---------------------------------------------------------------------------

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
}

function matchesType(value: unknown, expected: string): boolean {
  const actual = jsonTypeOf(value);
  if (expected === "number") return actual === "number" || actual === "integer";
  if (expected === "integer") return actual === "integer";
  return actual === expected;
}

/** Returns an error message string if invalid, or null if valid. */
function validateAgainstSchema(value: unknown, schema: Record<string, unknown>): string | null {
  const type = schema.type as string | string[] | undefined;
  if (typeof type === "string") {
    if (!matchesType(value, type)) {
      return `expected type ${type}, got ${jsonTypeOf(value)}`;
    }
  } else if (Array.isArray(type)) {
    if (!type.some((t) => matchesType(value, t))) {
      return `expected one of [${type.join(", ")}], got ${jsonTypeOf(value)}`;
    }
  }

  if (jsonTypeOf(value) === "object") {
    const obj = value as Record<string, unknown>;
    const required = schema.required as string[] | undefined;
    if (Array.isArray(required)) {
      for (const key of required) {
        if (!(key in obj)) return `missing required property "${key}"`;
      }
    }
    const properties = schema.properties as Record<string, unknown> | undefined;
    if (properties) {
      for (const [key, sub] of Object.entries(properties)) {
        if (key in obj && sub && typeof sub === "object") {
          const err = validateAgainstSchema(obj[key], sub as Record<string, unknown>);
          if (err) return `property "${key}": ${err}`;
        }
      }
    }
  }

  if (jsonTypeOf(value) === "array") {
    const items = schema.items as Record<string, unknown> | undefined;
    if (items && typeof items === "object") {
      const arr = value as unknown[];
      for (let i = 0; i < arr.length; i++) {
        const err = validateAgainstSchema(arr[i], items);
        if (err) return `item ${i}: ${err}`;
      }
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Message helpers
// ---------------------------------------------------------------------------

function assistantMessageFor(turn: AssistantTurn): AgentMessage {
  const content: AssistantContentBlock[] = [];
  if (turn.text) content.push({ type: "text", text: turn.text });
  for (const toolCall of turn.toolCalls) {
    content.push({ type: "tool_use", toolCall });
  }
  return { role: "assistant", content };
}

function imageBlock(base64: string): ImageBlock {
  return {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: base64 },
  };
}

function toolResultBlock(
  toolCallId: string,
  opts: { text?: string; screenshotBase64?: string; isError?: boolean },
): ToolResultBlock {
  const block: ToolResultBlock = { type: "tool_result", toolCallId };
  if (opts.text !== undefined) block.text = opts.text;
  if (opts.screenshotBase64) block.image = imageBlock(opts.screenshotBase64);
  if (opts.isError) block.isError = true;
  return block;
}

// ---------------------------------------------------------------------------
// Driver dispatch
// ---------------------------------------------------------------------------

async function runDriver(
  deps: AgentDeps,
  name: ToolType,
  input: unknown,
): Promise<DriverResult> {
  const driver = deps.driver;
  switch (name) {
    case "navigate":
      return driver.navigate(input as Parameters<typeof driver.navigate>[0]);
    case "click":
      return driver.click(input as Parameters<typeof driver.click>[0]);
    case "type":
      return driver.type(input as Parameters<typeof driver.type>[0]);
    case "scroll":
      return driver.scroll(input as Parameters<typeof driver.scroll>[0]);
    case "key":
      return driver.key(input as Parameters<typeof driver.key>[0]);
    case "open_tab":
      return driver.openTab(input as Parameters<typeof driver.openTab>[0]);
    case "switch_tab":
      return driver.switchTab(input as Parameters<typeof driver.switchTab>[0]);
    case "read_page": {
      const snap = await driver.readPage();
      return {
        text: snapshotToText(snap),
      };
    }
    case "screenshot": {
      const png = await driver.screenshot();
      return { text: "screenshot captured", screenshotBase64: png };
    }
    case "solve_captcha":
      return driver.solveCaptcha();
    case "finish":
      // finish does not touch the driver; handled by the loop directly.
      return {};
  }
}

function snapshotToText(snap: PageSnapshot): string {
  const els = snap.elements
    .map((e) => `[${e.ref}] ${e.role} "${e.name}"${e.selector ? ` (${e.selector})` : ""}`)
    .join("\n");
  return `URL: ${snap.url}\nTITLE: ${snap.title}\n\n${snap.markdown}\n\nELEMENTS:\n${els}`;
}

// ---------------------------------------------------------------------------
// Final page snapshot for the result
// ---------------------------------------------------------------------------

async function finalSnapshot(
  deps: AgentDeps,
): Promise<{ finalUrl: string; finalMarkdown: string }> {
  let finalUrl = "";
  try {
    finalUrl = deps.driver.currentUrl();
  } catch {
    finalUrl = "";
  }
  let finalMarkdown = "";
  try {
    const snap = await deps.driver.readPage();
    finalMarkdown = snap.markdown;
    if (!finalUrl) finalUrl = snap.url;
  } catch {
    finalMarkdown = "";
  }
  return { finalUrl, finalMarkdown };
}

// ---------------------------------------------------------------------------
// runAgent
// ---------------------------------------------------------------------------

class DeadlineExceeded extends Error {}

/** Resolve with `work`, or reject with DeadlineExceeded after `ms`. */
async function beforeDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineExceeded("timeout")), Math.max(0, ms));
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

interface FinishOutcome {
  kind: "finish";
  data: unknown;
  reason: StoppedReason; // "finished" | "schema_invalid"
}

/** Run the autonomous browse-and-act loop. */
export async function runAgent(
  config: AgentRunConfig,
  deps: AgentDeps,
): Promise<AgentResult> {
  const now = deps.now ?? (() => Date.now());
  const guard: Guard = deps.guard;
  const guardConfig: GuardConfig = config.guard;
  const startedAtMs = now();

  const transcript: TranscriptStep[] = [];
  let steps = 0;
  let usdSpent = 0;

  // Seed conversation: goal + initial navigation to the start URL.
  const messages: AgentMessage[] = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text:
            `Goal: ${config.goal}\n\n` +
            `You are an autonomous browser agent. The browser has been opened to ` +
            `${config.startUrl}. Use the available tools to accomplish the goal, then call ` +
            `finish with your structured answer.`,
        },
      ] satisfies UserContentBlock[],
    },
  ];

  // Initial navigate to the start URL (seed action, not a model step).
  try {
    await deps.driver.navigate({ url: config.startUrl });
  } catch {
    // A failed seed nav is non-fatal; the model can recover by navigating itself.
  }

  let correctiveRetryUsed = false;

  // Build the result with the latest known final page state.
  const finalize = async (
    data: unknown,
    stoppedReason: StoppedReason,
    error?: string,
    finalText?: string,
  ): Promise<AgentResult> => {
    const { finalUrl, finalMarkdown } = await finalSnapshot(deps);
    return {
      data,
      transcript,
      finalUrl,
      finalMarkdown,
      stoppedReason,
      steps,
      usdSpent,
      ...(error ? { error } : {}),
      ...(finalText ? { finalText } : {}),
    };
  };

  // The main loop. We bound iterations defensively by maxSteps so an
  // exhausted/misbehaving model can never spin forever.
  for (;;) {
    // Hard cap: step budget. Stop with a partial result before another turn.
    if (steps >= guardConfig.maxSteps) {
      return finalize(undefined, "max_steps");
    }
    // Hard cap: spend budget. Use `>=` (not `>`), matching the step cap above and
    // the canonical guard policy (guard.ts): once the whole budget is spent the
    // budget is exhausted, so we must stop BEFORE the next paid model.step() — the
    // guard only gates tool calls, so this top-of-loop check is the sole thing that
    // can prevent an over-budget model turn. A `>` let a run whose usdSpent landed
    // exactly on maxUsd take one more paid turn ("a budget that only reports after
    // the fact is not a budget").
    if (usdSpent >= guardConfig.maxUsd) {
      return finalize(undefined, "max_usd");
    }
    // Hard cap: wall clock.
    if (now() - startedAtMs > guardConfig.timeoutMs) {
      return finalize(undefined, "timeout");
    }

    let turn: AssistantTurn;
    try {
      // Race the step against the wall-clock budget left. The top-of-loop check
      // only runs between steps, so a slow model call could overrun timeoutMs.
      turn = await beforeDeadline(
        deps.model.step(messages, BROWSER_TOOL_SPECS),
        startedAtMs + guardConfig.timeoutMs - now(),
      );
    } catch (err) {
      if (err instanceof DeadlineExceeded) return finalize(undefined, "timeout");
      console.error(`[hypercrawl:agent] model step failed: ${(err as Error).message ?? err}`);
      // Carry the reason out. This used to be a bare `finalize(undefined,
      // "error")`, so a run that died on its very first model call reported
      // `steps: 0` and no cause at all: an expired ANTHROPIC_API_KEY, a
      // blocked endpoint and a malformed request all looked identical, and
      // identical to a bug in the loop itself.
      return finalize(undefined, "error", err instanceof Error ? err.message : String(err));
    }

    steps += 1;
    usdSpent += turn.usdCost ?? 0;

    const step: TranscriptStep = { index: steps, turn, results: [] };
    transcript.push(step);

    // Record the assistant's turn in the running transcript.
    messages.push(assistantMessageFor(turn));

    // Collect the tool_result blocks this turn produces (one user message).
    const resultBlocks: UserContentBlock[] = [];
    let finishOutcome: FinishOutcome | null = null;

    for (const [callIndex, toolCall] of turn.toolCalls.entries()) {
      const state: GuardState = {
        steps,
        usdSpent,
        startedAtMs,
        now: now(),
      };
      const decision: GuardDecision = guard.check(toolCall, state);

      if (!decision.allow) {
        step.results.push({ toolCall, guard: decision });
        resultBlocks.push(
          toolResultBlock(toolCall.id, {
            text: `refused: ${decision.reason}`,
            isError: true,
          }),
        );
        continue;
      }

      // Validate the model's raw input against the tool's zod schema.
      let parsed: unknown;
      try {
        parsed = validateToolInput(toolCall.name, toolCall.input);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        step.results.push({ toolCall, guard: decision, error: message });
        resultBlocks.push(
          toolResultBlock(toolCall.id, {
            text: `invalid tool input: ${message}`,
            isError: true,
          }),
        );
        continue;
      }

      // finish: validate (optional) schema, with ONE corrective retry.
      if (toolCall.name === "finish") {
        const data = (parsed as { data: unknown }).data;
        step.results.push({ toolCall, guard: decision, driver: {} });

        if (config.schema) {
          const err = validateAgainstSchema(data, config.schema);
          if (err) {
            if (!correctiveRetryUsed) {
              // First mismatch: prompt the model to correct and try once more.
              correctiveRetryUsed = true;
              resultBlocks.push(
                toolResultBlock(toolCall.id, {
                  text:
                    `Your finish data did not match the required schema (${err}). ` +
                    `Call finish again with corrected data that satisfies the schema.`,
                  isError: true,
                }),
              );
              // Any tool calls the model batched AFTER this finish are abandoned
              // (we are re-prompting for a corrected finish, not continuing the
              // turn), but every tool_use block still needs a matching tool_result
              // — otherwise the next model.step sends an assistant turn with an
              // unanswered tool_use, which the provider API rejects, aborting the
              // run instead of letting the corrective retry happen. Answer the
              // trailing calls with a skip notice rather than executing them.
              for (let j = callIndex + 1; j < turn.toolCalls.length; j++) {
                const skipped = turn.toolCalls[j]!;
                step.results.push({
                  toolCall: skipped,
                  guard: { allow: true },
                  error: "skipped: pending corrected finish",
                });
                resultBlocks.push(
                  toolResultBlock(skipped.id, {
                    text: "skipped: correct the finish data above and call finish again",
                    isError: true,
                  }),
                );
              }
              // Do NOT finish; fall through to feed the error back to the model.
              finishOutcome = null;
              break;
            }
            // Second mismatch after the corrective retry: give up.
            finishOutcome = { kind: "finish", data, reason: "schema_invalid" };
            break;
          }
        }
        finishOutcome = { kind: "finish", data, reason: "finished" };
        break;
      }

      // Normal browser tool: drive it.
      try {
        const driverResult = await runDriver(deps, toolCall.name, parsed);
        step.results.push({ toolCall, guard: decision, driver: driverResult });
        resultBlocks.push(
          toolResultBlock(toolCall.id, {
            text: driverResult.text,
            screenshotBase64: driverResult.screenshotBase64,
          }),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        step.results.push({ toolCall, guard: decision, error: message });
        resultBlocks.push(
          toolResultBlock(toolCall.id, {
            text: `tool error: ${message}`,
            isError: true,
          }),
        );
      }
    }

    // Terminal finish (success or exhausted retry).
    if (finishOutcome) {
      return finalize(finishOutcome.data, finishOutcome.reason);
    }

    // A turn with no tool calls. An end_turn with text is the model's final
    // answer: end the run instead of re-prompting it until max_steps.
    if (turn.toolCalls.length === 0) {
      const text = turn.text.trim();
      if (turn.stopReason === "end_turn" && text) {
        if (!config.schema) return finalize(text, "finished", undefined, text);
        // A schema needs structured data: ask once for finish, then give up.
        if (correctiveRetryUsed) return finalize(undefined, "schema_invalid", undefined, text);
        correctiveRetryUsed = true;
      }
      // Always answer with a user turn so the next request alternates roles.
      messages.push({
        role: "user",
        content: [
          {
            type: "text",
            text: config.schema
              ? "Call finish with your answer as data that matches the required schema."
              : "Use a tool to continue, or call finish with your answer.",
          },
        ],
      });
      continue;
    }

    // Feed the tool results (and/or guard/error messages) back to the model so
    // it can observe outcomes on its next turn.
    if (resultBlocks.length > 0) {
      messages.push({ role: "user", content: resultBlocks });
    }
  }
}

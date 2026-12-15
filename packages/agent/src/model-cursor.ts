/**
 * DOM-agent model over `agent -p --mode ask`. Same ReAct-over-text contract as
 * the Hermes model. The prompt is written to files by cursorAsk.
 */

import { cursorAsk, type CursorAsk } from "@hypercrawl/shared";
import type { AgentMessage, AgentModel, AssistantTurn, ToolCall, ToolSpec } from "@hypercrawl/browser";
import { buildHermesPrompt, parseHermesAction } from "./model-hermes.js";

export function createCursorAgentModel(opts: {
  env: Record<string, string | undefined>;
  model?: string;
  ask?: CursorAsk;
}): AgentModel {
  const ask = opts.ask ?? cursorAsk;
  let counter = 0;
  return {
    async step(messages: AgentMessage[], tools: ToolSpec[]): Promise<AssistantTurn> {
      const body = buildHermesPrompt(messages, tools);
      const raw = await ask({
        env: opts.env,
        system: body.system,
        prompt: body.prompt,
        ...(opts.model ? { model: opts.model } : {}),
      });
      const action = parseHermesAction(raw);
      if (action.kind === "tool") {
        counter += 1;
        const call: ToolCall = { id: `cu-${counter}`, name: action.name, input: action.input };
        return { text: "", toolCalls: [call], stopReason: "tool_use", usdCost: 0 };
      }
      return { text: action.text, toolCalls: [], stopReason: "end_turn", usdCost: 0 };
    },
  };
}

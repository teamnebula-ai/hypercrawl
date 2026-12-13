import { cursorAsk, type CursorAsk } from "@hypercrawl/shared";
import type { LlmClient } from "./generate.js";

/** Template generation through the same ask client as the DOM agent. */
export function createCursorClient(
  env: Record<string, string | undefined>,
  ask: CursorAsk = cursorAsk,
): LlmClient {
  return {
    complete(prompt: string) {
      return ask({
        env,
        system: "Return only the answer text.",
        prompt,
      });
    },
  };
}

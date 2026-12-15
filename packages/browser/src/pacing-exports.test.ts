/** The pacer is part of @hypercrawl/browser's public surface (the script runtime imports it). */
import { describe, it, expect } from "vitest";
import * as browser from "./index.js";

describe("@hypercrawl/browser pacing exports", () => {
  it("exports the pacer, limits and act driver", () => {
    for (const name of [
      "createPacer",
      "pacerFromEnv",
      "createActDriver",
      "createHumanRng",
      "sessionSeed",
      "planMousePath",
      "planTyping",
      "checkActionWindow",
      "limitsFromEnv",
      "createMemoryLedger",
      "PacingRefusedError",
      "HUMAN_PRIORS",
    ]) {
      expect(typeof (browser as Record<string, unknown>)[name], name).not.toBe("undefined");
    }
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeRunArtifacts, writeStepScreenshot } from "./artifacts.js";
import type {
  AgentResult,
  AssistantTurn,
  DriverResult,
  ToolCall,
  TranscriptStep,
} from "./types.js";

// ---------------------------------------------------------------------------
// Fixtures — fully synthetic, no network/browser. PNG bytes are arbitrary.
// ---------------------------------------------------------------------------

// 1x1 transparent PNG, base64 (no data: prefix).
const PNG_A =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG_B =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAANSURBVBhXY/jPwPAfAAUAAf/zPVKLAAAAAElFTkSuQmCC";

function makeTurn(text: string): AssistantTurn {
  return { text, toolCalls: [], stopReason: "tool_use", usdCost: 0.01 };
}

function makeCall(name: ToolCall["name"], id: string): ToolCall {
  return { id, name, input: {} };
}

function makeStep(
  index: number,
  driver?: DriverResult,
): TranscriptStep {
  const call = makeCall("screenshot", `tc-${index}`);
  return {
    index,
    turn: makeTurn(`step ${index}`),
    results: [
      {
        toolCall: call,
        guard: { allow: true },
        ...(driver ? { driver } : {}),
      },
    ],
  };
}

function makeResult(transcript: TranscriptStep[]): AgentResult {
  return {
    data: { ok: true },
    transcript,
    finalUrl: "https://example.com/done",
    finalMarkdown: "# done",
    stoppedReason: "finished",
    steps: transcript.length,
    usdSpent: 0.05,
  };
}

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "hc-artifacts-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// writeStepScreenshot
// ---------------------------------------------------------------------------

describe("writeStepScreenshot", () => {
  it("writes a PNG named by runId + step.index under the run dir", async () => {
    const step = makeStep(3);
    const path = await writeStepScreenshot(dataDir, "run-xyz", step, PNG_A);

    expect(path).toBe(join(dataDir, "agent-runs", "run-xyz", "step-3.png"));
    expect(existsSync(path)).toBe(true);

    // Bytes round-trip from base64.
    const bytes = readFileSync(path);
    expect(bytes.equals(Buffer.from(PNG_A, "base64"))).toBe(true);
  });

  it("does not generate the filename from a clock — same inputs => same path", async () => {
    const step = makeStep(7);
    const p1 = await writeStepScreenshot(dataDir, "run-1", step, PNG_A);
    const p2 = await writeStepScreenshot(dataDir, "run-1", step, PNG_B);
    expect(p1).toBe(p2);
  });
});

// ---------------------------------------------------------------------------
// writeRunArtifacts
// ---------------------------------------------------------------------------

describe("writeRunArtifacts", () => {
  it("writes transcript.json and one PNG per step that produced a screenshot", async () => {
    const transcript = [
      makeStep(1, { text: "navigated", screenshotBase64: PNG_A }),
      makeStep(2, { text: "read_page" }), // no screenshot
      makeStep(3, { text: "clicked", screenshotBase64: PNG_B }),
    ];
    const result = makeResult(transcript);

    const paths = await writeRunArtifacts(dataDir, "run-42", result);

    const runDir = join(dataDir, "agent-runs", "run-42");
    expect(paths.runDir).toBe(runDir);
    expect(paths.transcriptPath).toBe(join(runDir, "transcript.json"));

    // Only steps 1 and 3 have screenshots.
    expect(paths.screenshotPaths).toEqual([
      join(runDir, "step-1.png"),
      join(runDir, "step-3.png"),
    ]);
    for (const p of paths.screenshotPaths) {
      expect(existsSync(p)).toBe(true);
    }

    // No screenshot for step 2.
    expect(existsSync(join(runDir, "step-2.png"))).toBe(false);

    // transcript.json is valid JSON matching the result.
    const parsed = JSON.parse(readFileSync(paths.transcriptPath, "utf8"));
    expect(parsed.stoppedReason).toBe("finished");
    expect(parsed.finalUrl).toBe("https://example.com/done");
    expect(parsed.transcript).toHaveLength(3);
  });

  it("writes PNG bytes that round-trip from the step's base64", async () => {
    const transcript = [makeStep(1, { screenshotBase64: PNG_A })];
    const paths = await writeRunArtifacts(dataDir, "run-bytes", makeResult(transcript));
    const bytes = readFileSync(paths.screenshotPaths[0]!);
    expect(bytes.equals(Buffer.from(PNG_A, "base64"))).toBe(true);
  });

  it("uses the first screenshot when a step has multiple driver results", async () => {
    const step: TranscriptStep = {
      index: 5,
      turn: makeTurn("multi"),
      results: [
        {
          toolCall: makeCall("click", "a"),
          guard: { allow: true },
          driver: { text: "clicked", screenshotBase64: PNG_A },
        },
        {
          toolCall: makeCall("screenshot", "b"),
          guard: { allow: true },
          driver: { text: "shot", screenshotBase64: PNG_B },
        },
      ],
    };
    const paths = await writeRunArtifacts(dataDir, "run-multi", makeResult([step]));
    expect(paths.screenshotPaths).toEqual([
      join(dataDir, "agent-runs", "run-multi", "step-5.png"),
    ]);
    const bytes = readFileSync(paths.screenshotPaths[0]!);
    expect(bytes.equals(Buffer.from(PNG_A, "base64"))).toBe(true);
  });

  it("creates the run dir even when there are no screenshots", async () => {
    const transcript = [makeStep(1, { text: "read_page" })];
    const paths = await writeRunArtifacts(dataDir, "run-empty", makeResult(transcript));
    expect(paths.screenshotPaths).toEqual([]);
    expect(existsSync(paths.transcriptPath)).toBe(true);
    expect(readdirSync(join(dataDir, "agent-runs", "run-empty"))).toContain("transcript.json");
  });

  it("is idempotent — re-running overwrites without error", async () => {
    const transcript = [makeStep(1, { screenshotBase64: PNG_A })];
    const result = makeResult(transcript);
    await writeRunArtifacts(dataDir, "run-idem", result);
    const paths = await writeRunArtifacts(dataDir, "run-idem", result);
    expect(existsSync(paths.transcriptPath)).toBe(true);
    expect(paths.screenshotPaths).toHaveLength(1);
  });
});

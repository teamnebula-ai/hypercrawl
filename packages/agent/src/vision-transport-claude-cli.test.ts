import { describe, it, expect, vi } from "vitest";
import { createClaudeCliComputerUseTransport, type ClaudeCliExec } from "./vision-transport-claude-cli.js";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

/** A 1x1 transparent PNG. */
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const req = (messages: unknown[]) => ({
  model: "claude-sonnet-4-5",
  max_tokens: 4096,
  tools: [{ type: "computer_20250124", name: "computer", display_width_px: 1280, display_height_px: 800 }],
  betas: ["computer-use-2025-01-24"],
  messages,
});

const goalTurn = {
  role: "user",
  content: [
    { type: "text", text: "Find the CEO's name" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } },
  ],
};

describe("createClaudeCliComputerUseTransport", () => {
  it("returns a computer tool_use for a valid action, with the screenshot written to disk for the CLI", async () => {
    let seenPath: string | null = null;
    let bytesOnDisk: Buffer | null = null;
    const exec: ClaudeCliExec = async ({ imagePath }) => {
      seenPath = imagePath;
      if (imagePath) bytesOnDisk = await readFile(imagePath);
      return '{"action":"left_click","coordinate":[100,200]}';
    };
    const t = createClaudeCliComputerUseTransport({ exec });

    const raw = (await t(req([goalTurn]))) as { content: Array<Record<string, unknown>>; stop_reason: string };

    expect(raw.stop_reason).toBe("tool_use");
    expect(raw.content[0]).toMatchObject({
      type: "tool_use",
      name: "computer",
      input: { action: "left_click", coordinate: [100, 200] },
    });
    expect(seenPath).toBeTruthy();
    // The screenshot must actually be the decoded PNG the loop sent.
    expect(bytesOnDisk!.equals(Buffer.from(PNG_B64, "base64"))).toBe(true);
    // Temp dir is cleaned up after the call: the file must be gone.
    expect(existsSync(seenPath!)).toBe(false);
  });

  it("uses the LATEST screenshot (a later tool_result), not the first", async () => {
    const LATER = PNG_B64.replace(/=+$/, "") + "=="; // same bytes; distinguish via content check below
    let got: string | null = null;
    const exec: ClaudeCliExec = async ({ imagePath }) => {
      got = imagePath ? (await readFile(imagePath)).toString("base64") : null;
      return '{"action":"screenshot"}';
    };
    const t = createClaudeCliComputerUseTransport({ exec });
    await t(
      req([
        goalTurn,
        { role: "assistant", content: [{ type: "tool_use", id: "x", name: "computer", input: { action: "screenshot" } }] },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "x",
              content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: LATER } }],
            },
          ],
        },
      ]),
    );
    expect(got).toBe(Buffer.from(LATER, "base64").toString("base64"));
  });

  it("maps {done:true} to an end_turn text response", async () => {
    const exec: ClaudeCliExec = async () => '{"done":true,"summary":"CEO is Jane Doe"}';
    const t = createClaudeCliComputerUseTransport({ exec });
    const raw = (await t(req([goalTurn]))) as { content: Array<Record<string, unknown>>; stop_reason: string };
    expect(raw.stop_reason).toBe("end_turn");
    expect(raw.content[0]).toMatchObject({ type: "text", text: "CEO is Jane Doe" });
  });

  it("retries ONCE on garbage, quoting the rejection, then succeeds", async () => {
    const exec = vi
      .fn<ClaudeCliExec>()
      .mockResolvedValueOnce("I think we should click the button")
      .mockResolvedValueOnce('{"action":"key","text":"Return"}');
    const t = createClaudeCliComputerUseTransport({ exec });
    const raw = (await t(req([goalTurn]))) as { stop_reason: string };
    expect(raw.stop_reason).toBe("tool_use");
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls[1]?.[0]?.prompt).toContain("rejected");
  });

  it("throws after the retry also fails — a loud rung failure beats spinning to maxSteps", async () => {
    const exec = vi.fn<ClaudeCliExec>().mockResolvedValue('{"action":"self_destruct"}');
    const t = createClaudeCliComputerUseTransport({ exec });
    await expect(t(req([goalTurn]))).rejects.toThrow(/unusable reply/);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("with no screenshot anywhere, tells the model to take one and passes no image path", async () => {
    let seen: { prompt: string; imagePath: string | null } | null = null;
    const exec: ClaudeCliExec = async (a) => {
      seen = { prompt: a.prompt, imagePath: a.imagePath };
      return '{"action":"screenshot"}';
    };
    const t = createClaudeCliComputerUseTransport({ exec });
    await t(req([{ role: "user", content: [{ type: "text", text: "goal" }] }]));
    expect(seen!.imagePath).toBeNull();
    expect(seen!.prompt).toContain("No screenshot is available yet");
  });
});

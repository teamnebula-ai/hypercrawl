import { describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createClaudeCliSomTransport, type SomCliExec } from "./som-transport.js";
import { parseSomReply } from "./som-rung-real.js";

const imageB64 = Buffer.from("marked screenshot").toString("base64");
const request = (image = true) => ({ messages: [{ role: "user", content: [
  { type: "text", text: "Extract names; mark 2 is Show more" },
  ...(image ? [{ type: "image", source: { data: imageB64 } }] : []),
] }] });

describe("Claude CLI Set-of-Mark transport", () => {
  it.each([
    ['{"act":2}', { kind: "act", mark: 2 }],
    ['{"act":"2"}', { kind: "act", mark: 2 }],
    ['{"finish":{"names":["Ada"]}}', { kind: "finish", data: { names: ["Ada"] } }],
    ['{"finish":null}', { kind: "finish", data: null }],
    ['{"tool":"act","mark":2}', { kind: "act", mark: 2 }],
    ['{"tool":"finish","data":false}', { kind: "finish", data: false }],
    ['```json\n{"act":2}\n```', { kind: "act", mark: 2 }],
  ])("returns a rung-compatible reply for %s", async (text, expected) => {
    const transport = createClaudeCliSomTransport({ exec: async () => text });
    const reply = await transport(request());
    expect(parseSomReply(reply)).toEqual(expected);
    expect(reply).toMatchObject({ stop_reason: "tool_use", usage: { input_tokens: 0, output_tokens: 0 } });
  });

  it("reads decoded bytes, separates system instructions, retries once, and removes the directory", async () => {
    const paths: string[] = [];
    const exec = vi.fn(async ({ imagePath, system, prompt }: Parameters<SomCliExec>[0]) => {
      paths.push(imagePath!);
      expect(await readFile(imagePath!)).toEqual(Buffer.from(imageB64, "base64"));
      expect(system).toContain('"act"');
      expect(prompt).toContain("Extract names");
      return paths.length === 1 ? "narration" : '{"finish":["Ada"]}';
    });
    expect(parseSomReply(await createClaudeCliSomTransport({ exec })(request()))).toEqual({ kind: "finish", data: ["Ada"] });
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls[1]![0].prompt).toContain("rejected");
    expect(paths[0]).toBe(paths[1]);
    expect(existsSync(paths[0]!)).toBe(false);
  });

  it.each(['narration', '[]', 'null', '{"act":null}', '{"act":true}', '{"act":""}', '{"act":1.5}', '{"act":0}', '{"act":"Infinity"}', '{"act":2,"finish":{}}'])
    ("rejects %s after one retry and cleans up", async (text) => {
      let path = "";
      const exec = vi.fn(async ({ imagePath }: Parameters<SomCliExec>[0]) => { path = imagePath!; return text; });
      await expect(createClaudeCliSomTransport({ exec })(request())).rejects.toThrow("unusable reply");
      expect(exec).toHaveBeenCalledTimes(2);
      expect(existsSync(path)).toBe(false);
    });

  it("finds a screenshot outside the first user message", async () => {
    const exec: SomCliExec = async ({ imagePath, prompt }) => {
      expect(await readFile(imagePath!)).toEqual(Buffer.from(imageB64, "base64"));
      expect(prompt).toContain("Extract names");
      return '{"act":2}';
    };
    const params = request(false);
    params.messages.push({ role: "user", content: [{ type: "image", source: { data: imageB64 } }] } as typeof params.messages[number]);
    expect(parseSomReply(await createClaudeCliSomTransport({ exec })(params))).toEqual({ kind: "act", mark: 2 });
  });

  it("does not retry a failed invocation and removes its screenshot", async () => {
    let path = "";
    const failure = new Error("spawn failed");
    const exec = vi.fn(async ({ imagePath }: Parameters<SomCliExec>[0]) => { path = imagePath!; throw failure; });
    await expect(createClaudeCliSomTransport({ exec })(request())).rejects.toBe(failure);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(existsSync(path)).toBe(false);
  });

  it("handles requests without an image and gives each successful call a distinct id", async () => {
    const exec = vi.fn(async ({ imagePath, prompt }: Parameters<SomCliExec>[0]) => {
      expect(imagePath).toBeNull();
      expect(prompt).toContain("No screenshot");
      return '{"finish":0}';
    });
    const transport = createClaudeCliSomTransport({ exec });
    const first = await transport(request(false)) as { content: { id: string }[] };
    const second = await transport(request(false)) as { content: { id: string }[] };
    expect(first.content[0]!.id).not.toBe(second.content[0]!.id);
  });
});

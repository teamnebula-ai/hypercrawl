import { describe, expect, it, vi, beforeEach } from "vitest";
import { join } from "node:path";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: spawn }));
import { createClaudeCliImageExec } from "./claude-cli-image.js";

beforeEach(() => { spawn.mockReset(); });
const input = { prompt: "goal", system: "contract", imagePath: join(process.cwd(), "scratch-image", "screenshot.png") };
const succeed = (out: string) => spawn.mockImplementation((_bin, _args, _opts, cb) => cb(null, out, ""));

describe("scoped screenshot CLI execution", () => {
  it("uses a scoped Read rule, cwd, system channel, timeout and output cap", async () => {
    succeed(' {"act":2} \n');
    expect(await createClaudeCliImageExec("test-claude", "test-model", 1357, "SoM")(input)).toBe('{"act":2}');
    const [bin, args, options] = spawn.mock.calls[0]!;
    expect(bin).toBe("test-claude");
    expect(args).toEqual(["-p", "goal", "--model", "test-model", "--system-prompt", "contract", "--allowed-tools", `Read(${join(input.imagePath, "..")}/**)`]);
    expect(options).toEqual({ timeout: 1357, maxBuffer: 1024 * 1024, cwd: join(input.imagePath, "..") });
    expect(args).not.toContain("Read");
  });

  it("grants no screenshot Read permission when no image exists", async () => {
    succeed("ok");
    await createClaudeCliImageExec("claude", "test", 10)({ ...input, imagePath: null });
    const [, args, options] = spawn.mock.calls[0]!;
    expect(args).not.toContain("--allowed-tools");
    expect(options.cwd).toBeUndefined();
  });

  it("reports invocation failures with the transport label and a bounded stderr tail", async () => {
    spawn.mockImplementation((_bin, _args, _opts, cb) => cb(new Error("timeout"), "", "x".repeat(600)));
    await expect(createClaudeCliImageExec("claude", "test", 10, "SoM")(input)).rejects.toThrow(`claude CLI (SoM) failed: timeout (${"x".repeat(400)})`);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it.each(["vision", "SoM"])("rejects empty output with the %s label", async (label) => {
    succeed(" \n");
    await expect(createClaudeCliImageExec("claude", "test", 10, label)(input)).rejects.toThrow(`claude CLI (${label}) returned empty output`);
  });
});

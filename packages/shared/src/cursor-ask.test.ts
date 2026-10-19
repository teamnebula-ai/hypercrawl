import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cursorAsk } from "./cursor-ask.js";

const KEY = "test-cursor-key";
const PROMPT = `page ${"p".repeat(20_000)}`;

describe("cursorAsk", () => {
  it("fails before spawn when the key or binary is missing", async () => {
    const run = async () => "nope";
    await expect(cursorAsk({
      env: { HYPERCRAWL_CURSOR_BIN: "/bin/echo" },
      system: "",
      prompt: "x",
      run,
    })).rejects.toThrow(/CURSOR_API_KEY/);
    await expect(cursorAsk({
      env: { HYPERCRAWL_CURSOR_BIN: "agent", CURSOR_API_KEY: KEY },
      system: "",
      prompt: "x",
      run,
    })).rejects.toThrow(/HYPERCRAWL_CURSOR_BIN/);
  });

  it("runs a stub and removes the workspace", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hypercrawl-cursor-stub-"));
    const stub = join(dir, "agent");
    await writeFile(
      stub,
      `#!${process.execPath}\n` +
        "const fs = require('node:fs');\n" +
        "const stdin = fs.readFileSync(0, 'utf8');\n" +
        "const prompt = fs.readFileSync('prompt.txt', 'utf8');\n" +
        "const instructions = fs.readFileSync('instructions.txt', 'utf8');\n" +
        "process.stdout.write(JSON.stringify({\n" +
        "  argv: process.argv.slice(2),\n" +
        "  cwd: process.cwd(),\n" +
        "  stdin,\n" +
        "  instructions,\n" +
        "  promptLength: prompt.length,\n" +
        "  envKeys: Object.keys(process.env).sort(),\n" +
        "  keyLength: (process.env.CURSOR_API_KEY || '').length,\n" +
        "  hasAnthropic: Object.prototype.hasOwnProperty.call(process.env, 'ANTHROPIC_API_KEY'),\n" +
        "}));\n",
      { mode: 0o755 },
    );
    try {
      const raw = await cursorAsk({
        env: {
          HYPERCRAWL_CURSOR_BIN: stub,
          CURSOR_API_KEY: KEY,
          HYPERCRAWL_CURSOR_MODEL: "composer-2.5",
          ANTHROPIC_API_KEY: "sk-parent",
        },
        system: "Be brief.",
        prompt: PROMPT,
        timeoutMs: 10_000,
      });
      const body = JSON.parse(raw) as {
        argv: string[];
        cwd: string;
        stdin: string;
        instructions: string;
        promptLength: number;
        envKeys: string[];
        keyLength: number;
        hasAnthropic: boolean;
      };
      expect(body.argv[body.argv.indexOf("--model") + 1]).toBe("composer-2.5");
      expect(body.argv[body.argv.indexOf("--mode") + 1]).toBe("ask");
      expect(body.argv[body.argv.indexOf("--sandbox") + 1]).toBe("enabled");
      for (const flag of ["--force", "--yolo", "--trust", "--api-key", "--approve-mcps"]) {
        expect(body.argv).not.toContain(flag);
      }
      expect(body.argv.join("\n")).not.toContain(PROMPT);
      expect(body.argv.join("\n")).not.toContain(KEY);
      expect(body.instructions).toBe("Be brief.");
      expect(body.stdin).toBe("");
      expect(body.promptLength).toBe(PROMPT.length);
      expect(body.envKeys.filter((key) => !key.startsWith("__CF_"))).toEqual([
        "CURSOR_API_KEY", "HOME", "LANG", "PATH", "TMPDIR",
      ]);
      expect(body.keyLength).toBe(KEY.length);
      expect(body.hasAnthropic).toBe(false);
      await expect(access(body.cwd)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("redacts the key from a failed stub", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hypercrawl-cursor-fail-"));
    const stub = join(dir, "agent");
    await writeFile(
      stub,
      `#!${process.execPath}\nprocess.stderr.write(process.env.CURSOR_API_KEY || '');\nprocess.exit(1);\n`,
      { mode: 0o755 },
    );
    try {
      try {
        await cursorAsk({
          env: { HYPERCRAWL_CURSOR_BIN: stub, CURSOR_API_KEY: KEY },
          system: "",
          prompt: "x",
          timeoutMs: 10_000,
        });
        expect.fail("cursor should fail");
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        expect(message).toMatch(/\[redacted\]/);
        expect(message).not.toContain(KEY);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/**
 * One headless Cursor ask. The prompt stays in files. The API key stays in the
 * child environment. Reviews and generation do not pass --force.
 */

import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

const ASK =
  "Read instructions.txt and prompt.txt. Follow the instructions and answer the prompt. " +
  "Return only the answer text. Do not edit files or run commands.";

export interface CursorAskInput {
  env: Record<string, string | undefined>;
  system: string;
  prompt: string;
  model?: string;
  timeoutMs?: number;
  run?: CursorRun;
}

export interface CursorInvocation {
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export type CursorRun = (invocation: CursorInvocation) => Promise<string>;
export type CursorAsk = (input: CursorAskInput) => Promise<string>;

function cursorAskArgs(model?: string): string[] {
  const args = ["-p", "--mode", "ask", "--output-format", "text", "--sandbox", "enabled", "--workspace", "."];
  if (model) args.push("--model", model);
  args.push(ASK);
  return args;
}

function requireCursor(env: Record<string, string | undefined>): { binary: string; key: string; model?: string } {
  const binary = env.HYPERCRAWL_CURSOR_BIN?.trim() ?? "";
  const key = env.CURSOR_API_KEY ?? "";
  if (!binary || !isAbsolute(binary)) throw new Error("cursor needs an absolute HYPERCRAWL_CURSOR_BIN");
  if (!key || key.trim() !== key || key.length < 8) throw new Error("cursor needs CURSOR_API_KEY");
  const model = env.HYPERCRAWL_CURSOR_MODEL?.trim() || undefined;
  return { binary, key, model };
}

function childEnv(binary: string, key: string, home: string): NodeJS.ProcessEnv {
  return {
    PATH: `${dirname(binary)}:/usr/local/bin:/usr/bin:/bin`,
    HOME: home,
    TMPDIR: home,
    LANG: "C.UTF-8",
    CURSOR_API_KEY: key,
  };
}

function runCursor(
  binary: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  key: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new Error("Cursor generation timed out")));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", () => finish(() => reject(new Error("Cursor generation failed"))));
    child.on("close", (code) => {
      if (code === 0) {
        finish(() => resolve(Buffer.concat(out).toString("utf8")));
        return;
      }
      const tail = Buffer.concat(err).toString("utf8").split(key).join("[redacted]").trim().slice(-400);
      finish(() => reject(new Error(tail ? `Cursor generation failed: ${tail}` : "Cursor generation failed")));
    });
  });
}

/** Ask Cursor. Reads only `input.env`, so a missing key fails before any process starts. */
export async function cursorAsk(input: CursorAskInput): Promise<string> {
  const { binary, key, model: envModel } = requireCursor(input.env);
  try {
    await access(binary, constants.X_OK);
  } catch {
    throw new Error("cursor needs an absolute HYPERCRAWL_CURSOR_BIN");
  }
  const model = input.model?.trim() || envModel;
  const home = await mkdtemp(join(tmpdir(), "hypercrawl-cursor-"));
  try {
    await writeFile(join(home, "instructions.txt"), input.system, { mode: 0o600 });
    await writeFile(join(home, "prompt.txt"), input.prompt, { mode: 0o600 });
    const args = cursorAskArgs(model);
    const stdout = input.run
      ? await input.run({ binary, args, cwd: home, env: childEnv(binary, key, home), timeoutMs: input.timeoutMs ?? 120_000 })
      : await runCursor(binary, args, home, childEnv(binary, key, home), input.timeoutMs ?? 120_000, key);
    const answer = stdout.trim();
    if (!answer) throw new Error("cursor returned empty output");
    return answer;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

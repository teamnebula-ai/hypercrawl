/**
 * LLM runner. The real implementation shells out to the signed-in Claude Code CLI:
 *   claude -p --model <m> --output-format json --tools "" --strict-mcp-config
 *          --setting-sources "" --system-prompt <system> --no-session-persistence
 * The prompt goes on stdin (no argv size limit). No token is read or handled here.
 */
import { spawn } from "node:child_process";

export interface LlmRunInput { model: string; system: string; prompt: string }
export interface LlmRunOutput { text: string; tokens: number; notionalUsd: number }
export interface LlmRunner { run(input: LlmRunInput): Promise<LlmRunOutput> }

export interface ExecResult { code: number | null; stdout: string; stderr: string }
export type ExecFn = (a: { cmd: string; argv: string[]; stdin: string; timeoutMs: number }) => Promise<ExecResult>;

export interface RunnerOptions {
  exec?: ExecFn;
  sleep?: (ms: number) => Promise<void>;
  /** Pause when the usage/rate limit is hit (default 10 min). */
  pauseMs?: number;
  backoffBaseMs?: number;
  maxAttempts?: number;
  timeoutMs?: number;
  /** Give up after this many limit pauses in a row (default 200, about 33 h). */
  maxPauses?: number;
  onPause?: (ms: number, message: string) => void;
}

const RATE_LIMIT = /usage limit|rate[ -]?limit|limit reached|limit will reset|5-hour limit|weekly limit|too many requests|\b429\b|quota/i;
export function isRateLimit(text: string): boolean {
  return RATE_LIMIT.test(text);
}

export const realExec: ExecFn = ({ cmd, argv, stdin, timeoutMs }) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`claude call timed out after ${timeoutMs} ms`)); }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin.on("error", () => { /* closed early; surfaced via exit code */ });
    child.stdin.end(stdin);
  });

interface CliJson {
  is_error?: boolean;
  result?: string;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
}

export function createClaudeRunner(opts: RunnerOptions = {}): LlmRunner {
  const exec = opts.exec ?? realExec;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pauseMs = opts.pauseMs ?? 600_000;
  const base = opts.backoffBaseMs ?? 2_000;
  const maxAttempts = opts.maxAttempts ?? 5;
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const maxPauses = opts.maxPauses ?? 200;

  return {
    async run({ model, system, prompt }) {
      const argv = ["-p", "--model", model, "--output-format", "json", "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--system-prompt", system, "--no-session-persistence"];
      let attempts = 0;
      let pauses = 0;
      let last = "";
      for (;;) {
        let failure: string | null = null;
        try {
          const r = await exec({ cmd: "claude", argv, stdin: prompt, timeoutMs });
          let j: CliJson | null = null;
          try { j = JSON.parse(r.stdout) as CliJson; } catch { /* not JSON */ }
          if (j && j.is_error !== true && r.code === 0 && typeof j.result === "string") {
            const u = j.usage ?? {};
            const tokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
            return { text: j.result, tokens, notionalUsd: j.total_cost_usd ?? 0 };
          }
          failure = (j?.result ?? "") + " " + r.stderr + " " + (j ? "" : r.stdout.slice(0, 500));
          failure = `exit ${r.code}: ${failure.trim().slice(0, 500)}`;
        } catch (e) {
          failure = (e as Error).message;
        }
        last = failure;
        if (isRateLimit(failure)) {
          if (++pauses > maxPauses) throw new Error(`usage limit persisted after ${maxPauses} pauses: ${failure}`);
          opts.onPause?.(pauseMs, failure);
          await sleep(pauseMs);
          continue;
        }
        if (++attempts >= maxAttempts) throw new Error(`claude call failed after ${attempts} attempts: ${last}`);
        await sleep(base * 2 ** (attempts - 1));
      }
    },
  };
}

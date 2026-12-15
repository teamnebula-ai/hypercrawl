/**
 * The tool surface both drivers use: one `hypercrawl-mcp` stdio server per task,
 * on the DEFAULT toolset (the 8 verbs), with no LLM, captcha, proxy or unblocker
 * credentials (armEnv strips them). The LLM runs only in the harness, never in
 * the server. RecordingSession counts and times every call, for both drivers.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { armEnv } from "../arms.js";
import { descendants } from "../mcp-session.js";

const execFileP = promisify(execFile);

export interface ToolResult {
  isError: boolean;
  text: string;
}

export interface ToolInfo {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolSession {
  call(tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<ToolResult>;
  listTools(): Promise<ToolInfo[]>;
  close(): Promise<void>;
}

/** The 8 default verbs. hypercrawl_linkedin_read is also listed by the server (for the bridge) but is not a verb. */
export const VERBS = [
  "hypercrawl_read", "hypercrawl_data", "hypercrawl_act", "hypercrawl_find",
  "hypercrawl_session", "hypercrawl_watch", "hypercrawl_runs", "hypercrawl_status",
] as const;

export interface CallRecord {
  tool: string;
  args: Record<string, unknown>;
  isError: boolean;
  text: string;
  ms: number;
  /** Epoch ms when the call started (for lining calls up with server-side timestamps). */
  at?: number;
}

export type AfterCall = (rec: CallRecord) => void | Promise<void>;

class TimeoutError extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const t = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new TimeoutError(`timeout after ${ms}ms`)), Math.max(1, ms));
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/** Wraps a session: every call is timed and recorded; a thrown call becomes an error result. */
export class RecordingSession implements ToolSession {
  readonly calls: CallRecord[] = [];
  constructor(private inner: ToolSession, private afterCall?: AfterCall) {}

  async call(tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<ToolResult> {
    const t0 = Date.now();
    let r: ToolResult;
    try {
      r = await withTimeout(this.inner.call(tool, args, timeoutMs), timeoutMs);
    } catch (e) {
      r = { isError: true, text: e instanceof Error ? e.message : String(e) };
    }
    const rec: CallRecord = { tool, args, isError: r.isError, text: r.text, ms: Date.now() - t0, at: t0 };
    this.calls.push(rec);
    await this.afterCall?.(rec);
    return r;
  }

  listTools(): Promise<ToolInfo[]> {
    return this.inner.listTools();
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}

/**
 * Spawn the checkout's hypercrawl-mcp on the default toolset. `fixture` lets the egress check admit loopback.
 * `stderr` receives the server's stderr (otherwise discarded), e.g. Playwright's DEBUG=pw:api log for profiling.
 */
export async function openToolSession(o: {
  root: string; dbUrl: string; fixture: boolean; extraEnv?: Record<string, string>; stderr?: (chunk: string) => void;
}): Promise<ToolSession> {
  const base = armEnv(process.env, o.fixture ? "http://127.0.0.1/" : "https://example.com/", o.dbUrl);
  delete base.HYPERCRAWL_TOOLSETS;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...base, ...o.extraEnv })) if (v !== undefined) env[k] = v;
  const transport = new StdioClientTransport({
    command: join(o.root, "node_modules/.bin/tsx"),
    args: [join(o.root, "packages/hypercrawl-mcp/src/index.ts")],
    cwd: o.root,
    env,
    stderr: o.stderr ? "pipe" : "ignore",
  });
  if (o.stderr) {
    const sink = o.stderr;
    transport.stderr?.on("data", (b: Buffer) => sink(b.toString("utf8")));
  }
  const client = new Client({ name: "hypercrawl-h2h", version: "1.0.0" });
  await client.connect(transport);
  return {
    async call(tool, args, timeoutMs) {
      const r = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: timeoutMs });
      const content = Array.isArray(r.content) ? (r.content as Array<{ type: string; text?: string }>) : [];
      return { isError: r.isError === true, text: content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n") };
    },
    async listTools() {
      const r = await client.listTools();
      return r.tools.map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), inputSchema: t.inputSchema as Record<string, unknown> }));
    },
    async close() {
      // The server's browsers (act sessions) are killed with it, so no task leaks a Chromium.
      let kids: number[] = [];
      const pid = transport.pid;
      if (pid) {
        try {
          const { stdout } = await execFileP("ps", ["-A", "-o", "pid=,ppid=,command="], { maxBuffer: 16 * 1024 * 1024 });
          kids = descendants(stdout, pid).map((d) => d.pid);
        } catch {
          /* no process list: rely on the server's own shutdown */
        }
      }
      try {
        await client.close();
      } catch {
        /* already gone */
      }
      for (const k of kids) {
        try {
          process.kill(k, "SIGKILL");
        } catch {
          /* exited */
        }
      }
    },
  };
}

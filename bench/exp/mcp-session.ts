/**
 * The real MCP session for the HyperCrawl arms: one fresh `hypercrawl-mcp` stdio server per page,
 * run with the checkout's own tsx and node_modules, so A-main and B-branch are driven identically
 * and no state (response cache, throttle, browser pool) leaks between pages.
 *
 * While the session is open the server's process tree is sampled every ~50 ms; the time at least
 * one Chromium process existed under it is the arm's `browserSeconds`.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { browserSecondsFromSamples, makeMcpArm, type Arm, type BrowserSample, type McpSession } from "./arms.js";

const execFileP = promisify(execFile);
const BROWSER_RE = /chrom|headless_shell|firefox|webkit/i;

/** Pure: given `ps -A -o pid=,ppid=,command=` output, the descendants of `root`. */
export function descendants(psOutput: string, root: number): Array<{ pid: number; command: string }> {
  const rows: Array<{ pid: number; ppid: number; command: string }> = [];
  for (const line of psOutput.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! });
  }
  const out: Array<{ pid: number; command: string }> = [];
  const seen = new Set<number>([root]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of rows) {
      if (!seen.has(r.pid) && seen.has(r.ppid)) {
        seen.add(r.pid);
        out.push({ pid: r.pid, command: r.command });
        grew = true;
      }
    }
  }
  return out;
}

export async function openMcpSession(o: { root: string; env: Record<string, string | undefined> }): Promise<McpSession> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.env)) if (v !== undefined) env[k] = v;
  const transport = new StdioClientTransport({
    command: join(o.root, "node_modules/.bin/tsx"),
    args: [join(o.root, "packages/hypercrawl-mcp/src/index.ts")],
    cwd: o.root,
    env,
    stderr: "ignore",
  });
  const client = new Client({ name: "hypercrawl-exp", version: "1.0.0" });
  await client.connect(transport);

  const samples: BrowserSample[] = [];
  const kids = new Set<number>();
  let stop = false;
  const sampler = (async () => {
    while (!stop) {
      const pid = transport.pid;
      if (pid) {
        try {
          const { stdout } = await execFileP("ps", ["-A", "-o", "pid=,ppid=,command="], { maxBuffer: 16 * 1024 * 1024 });
          const d = descendants(stdout, pid);
          const browsers = d.filter((x) => BROWSER_RE.test(x.command));
          for (const b of browsers) kids.add(b.pid);
          samples.push({ t: Date.now(), browser: browsers.length > 0 });
        } catch {
          /* a failed sample is skipped */
        }
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  })();

  return {
    async call(tool, args, timeoutMs) {
      const r = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: timeoutMs });
      const content = Array.isArray(r.content) ? (r.content as Array<{ type: string; text?: string }>) : [];
      const text = content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
      return { isError: r.isError === true, text };
    },
    browserSeconds: () => browserSecondsFromSamples(samples),
    async close() {
      stop = true;
      await sampler.catch(() => {});
      try {
        await client.close();
      } catch {
        /* already gone */
      }
      for (const pid of kids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* exited */
        }
      }
    },
  };
}

export function makeHyperCrawlArm(name: "A-main" | "B-branch" | "D-variant", root: string, dbUrl: string): Arm {
  return makeMcpArm({ name, root, dbUrl, openSession: openMcpSession });
}

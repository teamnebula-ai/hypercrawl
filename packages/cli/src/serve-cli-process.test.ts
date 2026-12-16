import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, request } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const children: ChildProcessWithoutNullStreams[] = [];
afterEach(() => { for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL"); });
async function freePort() {
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>((resolve) => socket.close(() => resolve())); return port;
}
function launch(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, ["--import", "tsx", "packages/cli/src/index.ts", "serve", ...args], {
    cwd: root, env: { PATH: process.env.PATH, HOME: process.env.HOME, HYPERCRAWL_AUTH_DISABLED: "1", ...env },
    stdio: "pipe",
  });
  children.push(child); let stdout = "", stderr = "";
  child.stdout.on("data", (c) => { stdout += c.toString(); }); child.stderr.on("data", (c) => { stderr += c.toString(); });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  async function until(text: string) {
    const deadline = Date.now() + 8000;
    while (!(stdout + stderr).includes(text)) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Missing ${text}: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  return { child, exited, until, stderr: () => stderr, stdout: () => stdout };
}

describe("actual CLI serving lifetime", () => {
  it.each(["SIGINT", "SIGTERM"] as const)("closes HTTP and the bridge for %s", async (signal) => {
    const port = await freePort(), wsPort = await freePort();
    const f = launch(["--transport", "http", "--http-host", "127.0.0.1", "--http-port", String(port)], { HYPERCRAWL_WS_PORT: String(wsPort) });
    await f.until("HTTP MCP listening");
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    f.child.kill(signal); expect(await f.exited).toEqual({ code: 0, signal: null });
    const rebound = createServer(); await new Promise<void>((resolve, reject) => { rebound.once("error", reject); rebound.listen(wsPort, "127.0.0.1", resolve); });
    await new Promise<void>((resolve) => rebound.close(() => resolve()));
  }, 12000);
  it("lets the Collector extension reach the save routes with a key, and still refuses web pages", async () => {
    const port = await freePort();
    const f = launch(["--transport", "http", "--http-host", "127.0.0.1", "--http-port", String(port)], { HYPERCRAWL_WS_PORT: String(await freePort()), HYPERCRAWL_AUTH_DISABLED: "0", HYPERCRAWL_MCP_TOKEN: "fixture" });
    await f.until("HTTP MCP listening");
    // fetch() drops an Origin header, so this uses node:http, as Chrome's request would look on the wire.
    const post = (path: string, origin: string, authorization?: string) => new Promise<string>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { origin, "content-type": "application/json", ...(authorization ? { authorization } : {}) } }, (res) => {
        let body = ""; res.on("data", (c) => { body += String(c); }); res.on("end", () => resolve(`${res.statusCode} ${body}`));
      });
      req.on("error", reject); req.end("{}");
    });
    const collector = "chrome-extension://pfkfbmkdpjfaeeleebiggmainkhijdlb";
    const key = `Bearer hc_${"0".repeat(48)}`;
    for (const path of ["/v1/sessions", "/v1/datasets"]) {
      expect(await post(path, collector, key), path).not.toContain("origin not allowed");
      expect(await post(path, collector), path).toContain("403 {\"error\":\"origin not allowed\"}");
      expect(await post(path, "https://evil.example", key), path).toContain("403 {\"error\":\"origin not allowed\"}");
    }
    expect(await post("/mcp", collector, key)).toContain("origin not allowed");
    // A save refused before sign-in still shows up in the log; a web page's request does not.
    await f.until('[hypercrawl:extension] {"name":"scrape_page"');
    expect(f.stderr()).toMatch(/\[hypercrawl:extension\] \{"name":"save_login".*"reason":"forbidden".*"status":403\}/);
    expect(f.stderr().split("[hypercrawl:extension]")).toHaveLength(5);
    f.child.kill("SIGTERM"); await f.exited;
  }, 12000);
  it.each(["/crawl", "/apply", "/mcp", "/v1/health", "/internal/mcp-credentials/list"])("releases a stalled %s body during HTTP shutdown", async (path) => {
    const port = await freePort();
    const f = launch(["--transport", "http", "--http-host", "127.0.0.1", "--http-port", String(port)], { HYPERCRAWL_WS_PORT: String(await freePort()), HYPERCRAWL_AUTH_DISABLED: "0", HYPERCRAWL_MCP_TOKEN: "fixture", HYPERCRAWL_PROVISIONING_TOKEN: "fixture" });
    await f.until("HTTP MCP listening");
    const upload = request({ host: "127.0.0.1", port, path, method: "POST", headers: { "Content-Length": "100", Authorization: "Bearer fixture" } });
    upload.on("error", () => undefined); upload.write("partial");
    await new Promise((resolve) => setTimeout(resolve, 50));
    f.child.kill("SIGTERM"); expect(await f.exited).toEqual({ code: 0, signal: null }); upload.destroy();
  }, 12000);
  it.each(["/healthz", "/internal/mcp-credentials/list"])("retains incomplete uploads after an early %s reply", async (path) => {
    const port = await freePort();
    const f = launch(["--transport", "http", "--http-host", "127.0.0.1", "--http-port", String(port)], { HYPERCRAWL_WS_PORT: String(await freePort()) });
    await f.until("HTTP MCP listening");
    let replied!: () => void;
    const reply = new Promise<void>((resolve) => { replied = resolve; });
    const upload = request({ host: "127.0.0.1", port, path, method: path === "/healthz" ? "GET" : "POST", headers: { "Content-Length": "100" } }, (res) => { res.resume(); replied(); });
    upload.on("error", () => undefined); upload.write("partial");
    try { await reply; f.child.kill("SIGTERM"); expect(await f.exited).toEqual({ code: 0, signal: null }); }
    finally { upload.destroy(); }
  }, 12000);
  it("keeps credential-free capability diagnostics on stderr during stdio initialization", async () => {
    const f = launch([], { HYPERCRAWL_WS_PORT: String(await freePort()), HYPERCRAWL_PROXIES: "http://fixture:synthetic-password@proxy.invalid:8080" });
    f.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "capability-test", version: "1" } } }) + "\n");
    await f.until('"serverInfo"');
    expect(f.stderr()).toContain("hypercrawl: capabilities armed: native-capture (via HYPERCRAWL_PROXIES), rotation-pool (1 exit)");
    expect(f.stderr()).not.toContain("synthetic-password");
    expect(f.stderr()).not.toContain("proxy.invalid");
    expect(f.stdout()).not.toContain("hypercrawl: capabilities");
    expect(f.stdout().trim().split("\n").map(line => JSON.parse(line)).some(message => message.id === 1)).toBe(true);
    f.child.stdin.end(); expect(await f.exited).toEqual({ code: 0, signal: null });
  }, 12000);
  it("drains on stdio EOF after protocol initialization", async () => {
    const f = launch([], { HYPERCRAWL_WS_PORT: String(await freePort()) });
    f.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "lifetime-test", version: "1" } } }) + "\n");
    await f.until('"serverInfo"'); f.child.stdin.end(); expect(await f.exited).toEqual({ code: 0, signal: null });
  }, 12000);
  it.each([false, true])("registers run tools only with opt-in (enabled: %s) and drains workers", async (enabled) => {
    const closedPort = await freePort();
    const f = launch([], { HYPERCRAWL_WS_PORT: String(await freePort()),
      ...(enabled ? { HYPERCRAWL_RUNS_ENABLED: "1", DATABASE_URL: `postgresql://fixture:fixture@127.0.0.1:${closedPort}/fixture`, APP_DATABASE_URL: `postgresql://fixture:fixture@127.0.0.1:${closedPort}/fixture` } : {}) });
    f.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "lifetime-test", version: "1" } } }) + "\n");
    await f.until('"serverInfo"');
    f.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    f.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    await f.until('"id":2');
    const listed = f.stdout().trim().split("\n").map((line) => JSON.parse(line)).find((message) => message.id === 2);
    expect(listed.result.tools.some((tool: { name: string }) => tool.name === "hypercrawl_runs")).toBe(enabled);
    f.child.stdin.end(); expect(await f.exited).toEqual({ code: 0, signal: null });
  }, 12000);
  it("cleans startup resources after HTTP listen failure", async () => {
    const blocker = createServer(); await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const port = (blocker.address() as { port: number }).port;
    try {
      const f = launch(["--transport", "http", "--http-host", "127.0.0.1", "--http-port", String(port)], { HYPERCRAWL_WS_PORT: String(await freePort()) });
      expect(await f.exited).toEqual({ code: 1, signal: null }); expect(f.stderr()).toContain("command failed");
    } finally { await new Promise<void>((resolve) => blocker.close(() => resolve())); }
  }, 12000);
  it.each(["auth", "runs"])("cleans startup resources after %s configuration failure", async (which) => {
    const f = launch(["--transport", "http"], { HYPERCRAWL_WS_PORT: String(await freePort()),
      ...(which === "auth" ? { HYPERCRAWL_AUTH_DISABLED: "0" } : { HYPERCRAWL_RUNS_ENABLED: "1" }) });
    expect(await f.exited).toEqual({ code: 1, signal: null });
    expect(f.stderr()).toContain("command failed");
  }, 12000);
});

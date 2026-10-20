import { afterEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtemp, mkdir, writeFile, readFile, stat, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import WebSocket from "ws";
import { startCollectorBroker } from "./collector.js";
import { createCollectorMcpGateway } from "./mcp-gateway.js";
import type { RemoteClient, ToolCatalog } from "./collector-mcp-remote.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const source = (name: string) => fileURLToPath(new URL(`../../../deploy/gcp/${name}`, import.meta.url));
const config = { extensionId: "abcdefghijklmnopabcdefghijklmnop", token: "t".repeat(48), tenant: "local" as const, port: 9867 };
const catalog: ToolCatalog = { serverInfo: { name: "hypercrawl", version: "test" }, tools: ["hypercrawl_linkedin_read", "hypercrawl_browser_open"].map(name => ({ name, inputSchema: { type: "object" } })) };

it("uses real stdio peers for local reads and releases only the closing peer's remote engine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "collector stdio ")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const remoteClose = vi.fn(async () => {});
  const createRemote = vi.fn(async () => ({ transport: {}, close: remoteClose, ping: async () => ({}), callTool: async () => ({ content: [{ type: "text", text: "opened" }] }) }) as unknown as RemoteClient);
  const broker = await startCollectorBroker(config, { port: 0, mcp: read => createCollectorMcpGateway(catalog, read, createRemote) }); cleanup.push(() => broker.stop());
  const ws = new WebSocket(`ws://127.0.0.1:${broker.port}/`, { origin: `chrome-extension://${config.extensionId}` });
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  ws.on("message", raw => { const req = JSON.parse(String(raw)); ws.send(JSON.stringify({ id: req.id, ok: true, result: { url: req.url, title: "Feed", html: "<main>Content</main>", text: "Content", authenticated: true, source: "chrome-profile" } })); });
  const path = join(dir, "collector.json"); await writeFile(path, JSON.stringify({ ...config, port: broker.port }), { mode: 0o600 });
  const peers = await Promise.all([1, 2, 3].map(async () => {
    const client = new Client({ name: "stdio-test", version: "1" }); cleanup.push(() => client.close());
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", source("local-stdio.ts")], env: { ...getDefaultEnvironment(), HYPERCRAWL_COLLECTOR_CONFIG: path }, stderr: "ignore" }));
    expect((await client.listTools()).tools).toHaveLength(2); await client.ping(); return client;
  }));
  expect(createRemote).not.toHaveBeenCalled();
  const result = await peers[0]!.callTool({ name: "hypercrawl_linkedin_read" });
  expect(result.structuredContent).toMatchObject({ authenticated: true, source: "chrome-profile" });
  expect(JSON.stringify(result)).not.toContain("html"); expect(createRemote).not.toHaveBeenCalled();
  await peers[0]!.callTool({ name: "hypercrawl_browser_open" }); expect(createRemote).toHaveBeenCalledOnce();
  await peers[0]!.close(); await vi.waitFor(() => expect(remoteClose).toHaveBeenCalledOnce());
  await peers[1]!.ping(); expect((await peers[1]!.callTool({ name: "hypercrawl_linkedin_read" })).isError).not.toBe(true);
});

it("recovers after a broker restart without replaying a rejected tool", async () => {
  const dir = await mkdtemp(join(tmpdir(), "collector restart ")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const execute = vi.fn(async () => ({ content: [{ type: "text", text: "opened once" }] }));
  const createRemote = async () => ({ transport: {}, close: async () => {}, ping: async () => ({}), callTool: execute }) as unknown as RemoteClient;
  const start = (port: number) => startCollectorBroker(config, {
    port, mcp: read => createCollectorMcpGateway(catalog, read, createRemote),
  });
  let broker = await start(0); const port = broker.port; cleanup.push(() => broker.stop());
  const path = join(dir, "collector.json"); await writeFile(path, JSON.stringify({ ...config, port }), { mode: 0o600 });
  const client = new Client({ name: "restart-test", version: "1" }); cleanup.push(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", source("local-stdio.ts")], env: { ...getDefaultEnvironment(), HYPERCRAWL_COLLECTOR_CONFIG: path }, stderr: "ignore" }));
  expect((await client.listTools()).tools).toHaveLength(2);

  await broker.stop(); broker = await start(port);
  await expect(client.callTool({ name: "hypercrawl_browser_open" })).rejects.toThrow("session restored after expiry");
  expect(execute).not.toHaveBeenCalled();
  expect(await client.callTool({ name: "hypercrawl_browser_open" })).toMatchObject({ content: [{ text: "opened once" }] });
  expect(execute).toHaveBeenCalledTimes(1);

  await broker.stop(); broker = await start(port);
  const lists = await Promise.all([client.listTools(), client.listTools()]);
  expect(lists.map(result => result.tools.length)).toEqual([2, 2]);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(await client.callTool({ name: "hypercrawl_browser_open" })).toMatchObject({ content: [{ text: "opened once" }] });
  expect(execute).toHaveBeenCalledTimes(2);
});

it("installs a quoted local wrapper and rejects unrelated launchers before mutation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "collector plugin ")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "scripts")); const manifest = join(dir, ".mcp.json");
  const data = { mcpServers: { hypercrawl: { command: "/bin/zsh", args: ["old.sh"], cwd: ".", startup_timeout_sec: 120 } } };
  await writeFile(manifest, JSON.stringify(data), { mode: 0o640 });
  execFileSync("bash", [source("install-collector-stdio.sh"), dir]);
  const installed = JSON.parse(await readFile(manifest, "utf8"));
  const resolvedWrapper = await realpath(join(dir, "scripts/run-hypercrawl-local.sh"));
  expect(installed.mcpServers.hypercrawl).toEqual({ ...data.mcpServers.hypercrawl, args: [resolvedWrapper] });
  expect((await stat(manifest)).mode & 0o777).toBe(0o640);
  const wrapper = join(dir, "scripts/run-hypercrawl-local.sh"); expect((await stat(wrapper)).mode & 0o777).toBe(0o755);
  execFileSync("/bin/zsh", ["-n", wrapper]); const previous = await readFile(wrapper, "utf8");
  delete installed.mcpServers.hypercrawl.cwd; await writeFile(manifest, JSON.stringify(installed));
  execFileSync("bash", [source("install-collector-stdio.sh"), dir]);
  expect(JSON.parse(await readFile(manifest, "utf8")).mcpServers.hypercrawl.args).toEqual([resolvedWrapper]);
  installed.mcpServers.hypercrawl.command = "other-command"; await writeFile(manifest, JSON.stringify(installed));
  expect(() => execFileSync("bash", [source("install-collector-stdio.sh"), dir], { stdio: "ignore" })).toThrow();
  expect(await readFile(wrapper, "utf8")).toBe(previous); expect(JSON.parse(await readFile(manifest, "utf8"))).toEqual(installed);
});

import { afterEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtemp, mkdir, writeFile, readFile, stat, rm, realpath, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { startCollectorBroker } from "./collector.js";
import { createCollectorMcpGateway } from "./mcp-gateway.js";
import type { RemoteClient, ToolCatalog } from "./collector-mcp-remote.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const source = (name: string) => fileURLToPath(new URL(`../../../deploy/collector/${name}`, import.meta.url));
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

it("recovers the first standalone read after a broker restart and executes it once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "collector read restart ")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const execute = vi.fn(async () => ({ content: [{ type: "text", text: "healthy" }] }));
  const createRemote = async () => ({ transport: {}, close: async () => {}, ping: async () => ({}), callTool: execute }) as unknown as RemoteClient;
  const readCatalog: ToolCatalog = { ...catalog, tools: [{ name: "hypercrawl_account_list", inputSchema: { type: "object" } }] };
  const start = (port: number) => startCollectorBroker(config, { port, mcp: read => createCollectorMcpGateway(readCatalog, read, createRemote) });
  let broker = await start(0); const port = broker.port; cleanup.push(() => broker.stop());
  const path = join(dir, "collector.json"); await writeFile(path, JSON.stringify({ ...config, port }), { mode: 0o600 });
  const client = new Client({ name: "read-restart-test", version: "1" }); cleanup.push(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", source("local-stdio.ts")], env: { ...getDefaultEnvironment(), HYPERCRAWL_COLLECTOR_CONFIG: path }, stderr: "ignore" }));
  await broker.stop(); broker = await start(port);
  expect(await client.callTool({ name: "hypercrawl_account_list" })).toMatchObject({ content: [{ text: "healthy" }] });
  expect(execute).toHaveBeenCalledTimes(1);
  await broker.stop();
  const recovering = client.callTool({ name: "hypercrawl_account_list" });
  await delay(750);
  broker = await start(port);
  expect(await recovering).toMatchObject({ content: [{ text: "healthy" }] });
  expect(execute).toHaveBeenCalledTimes(2);
  // No replay even if the tool itself fails after dispatch.
  execute.mockRejectedValueOnce(new Error("ambiguous operation failure"));
  await client.callTool({ name: "hypercrawl_account_list" }).catch(() => {});
  expect(execute).toHaveBeenCalledTimes(3);
});

it("waits for a late-starting broker and supports a newly launched peer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "collector cold start ")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const createRemote = async () => { throw new Error("metadata must not start a remote engine"); };
  let broker = await startCollectorBroker(config, { port: 0 });
  const port = broker.port; await broker.stop(); cleanup.push(() => broker.stop());
  const path = join(dir, "collector.json"); await writeFile(path, JSON.stringify({ ...config, port }), { mode: 0o600 });
  const makeClient = () => new Client({ name: "cold-start-test", version: "1" });
  const transport = () => new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", source("local-stdio.ts")], env: { ...getDefaultEnvironment(), HYPERCRAWL_COLLECTOR_CONFIG: path }, stderr: "ignore" as const });
  const client = makeClient(); cleanup.push(() => client.close());
  let settled = false;
  const initializing = client.connect(transport()).finally(() => { settled = true; });
  await delay(1_500);
  expect(settled).toBe(false);
  broker = await startCollectorBroker(config, { port, mcp: read => createCollectorMcpGateway(catalog, read, createRemote) });
  await initializing;
  expect((await client.listTools()).tools).toHaveLength(2);
  await client.close();
  const restarted = makeClient(); cleanup.push(() => restarted.close());
  await restarted.connect(transport());
  expect((await restarted.listTools()).tools).toHaveLength(2);
});

it("fails invalid authentication promptly instead of retrying it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "collector bad auth ")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const broker = await startCollectorBroker(config, { port: 0 }); cleanup.push(() => broker.stop());
  const path = join(dir, "collector.json"); await writeFile(path, JSON.stringify({ ...config, token: "w".repeat(48), port: broker.port }), { mode: 0o600 });
  const client = new Client({ name: "bad-auth-test", version: "1" }); cleanup.push(() => client.close());
  const began = Date.now();
  await expect(client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", source("local-stdio.ts")], env: { ...getDefaultEnvironment(), HYPERCRAWL_COLLECTOR_CONFIG: path }, stderr: "ignore" }))).rejects.toThrow();
  expect(Date.now() - began).toBeLessThan(5_000);
});

it("installs a quoted local wrapper and rejects unrelated launchers before mutation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "collector plugin ")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "scripts")); const manifest = join(dir, ".mcp.json");
  const data = { mcpServers: { hypercrawl: { command: "/bin/zsh", args: ["old.sh"], cwd: ".", startup_timeout_sec: 120 } } };
  await writeFile(manifest, JSON.stringify(data), { mode: 0o640 });
  execFileSync("bash", [source("install-collector-stdio.sh"), dir]);
  const installed = JSON.parse(await readFile(manifest, "utf8"));
  const resolvedWrapper = await realpath(join(dir, "scripts/run-hypercrawl.sh"));
  expect(installed.mcpServers.hypercrawl).toEqual({ ...data.mcpServers.hypercrawl, args: ["${PLUGIN_ROOT}/scripts/run-hypercrawl.sh"], cwd: "${PLUGIN_ROOT}" });
  expect((await stat(manifest)).mode & 0o777).toBe(0o640);
  const wrapper = resolvedWrapper; expect((await stat(wrapper)).mode & 0o777).toBe(0o755);
  execFileSync("/bin/zsh", ["-n", wrapper]); const previous = await readFile(wrapper, "utf8");
  delete installed.mcpServers.hypercrawl.cwd; await writeFile(manifest, JSON.stringify(installed));
  execFileSync("bash", [source("install-collector-stdio.sh"), dir]);
  expect(JSON.parse(await readFile(manifest, "utf8")).mcpServers.hypercrawl.args).toEqual(["${PLUGIN_ROOT}/scripts/run-hypercrawl.sh"]);
  installed.mcpServers.hypercrawl.command = "other-command"; await writeFile(manifest, JSON.stringify(installed));
  expect(() => execFileSync("bash", [source("install-collector-stdio.sh"), dir], { stdio: "ignore" })).toThrow();
  expect(await readFile(wrapper, "utf8")).toBe(previous); expect(JSON.parse(await readFile(manifest, "utf8"))).toEqual(installed);
});

it("keeps the local adapter working after replacement by an untouched plugin-cache copy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "collector plugin update ")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const plugin = join(dir, "marketplace source"); await mkdir(join(plugin, "scripts"), { recursive: true });
  await writeFile(join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: { hypercrawl: { command: "/bin/zsh", args: ["old.sh"] } } }));
  execFileSync("bash", [source("install-collector-stdio.sh"), plugin]);
  const wrapper = await readFile(join(plugin, "scripts/run-hypercrawl.sh"), "utf8");
  expect(wrapper).not.toContain("--import tsx");
  expect(wrapper).not.toContain(fileURLToPath(new URL("../../..", import.meta.url)));
  expect((await stat(join(plugin, "scripts/local-stdio.mjs"))).size).toBeGreaterThan(1000);
  const execute = vi.fn(async () => ({ content: [{ type: "text", text: "healthy" }] }));
  const createRemote = async () => ({ transport: {}, close: async () => {}, ping: async () => ({}), callTool: execute }) as unknown as RemoteClient;
  const tools: ToolCatalog = { ...catalog, tools: [{ name: "hypercrawl_account_list", inputSchema: { type: "object" } }] };
  const broker = await startCollectorBroker(config, { port: 0, mcp: read => createCollectorMcpGateway(tools, read, createRemote) }); cleanup.push(() => broker.stop());
  const path = join(dir, "collector.json"); const bytes = JSON.stringify({ ...config, port: broker.port });
  await writeFile(path, bytes, { mode: 0o600 });
  for (const version of ["v1", "v2"]) {
    const cached = join(dir, "cache", version); await cp(plugin, cached, { recursive: true });
    const client = new Client({ name: "packaged-update-test", version: "1" }); cleanup.push(() => client.close());
    await client.connect(new StdioClientTransport({ command: "/bin/zsh", args: [join(cached, "scripts/run-hypercrawl.sh")], cwd: dir,
      env: { ...getDefaultEnvironment(), HYPERCRAWL_COLLECTOR_CONFIG: path, HYPERCRAWL_NODE: process.execPath }, stderr: "ignore" }));
    expect(await client.callTool({ name: "hypercrawl_account_list" })).toMatchObject({ content: [{ text: "healthy" }] });
    await client.close();
    expect(await readFile(path, "utf8")).toBe(bytes);
  }
  expect(execute).toHaveBeenCalledTimes(2);
});

/** Lightweight per-chat MCP peer; protocol cancellation/session handling stays in the SDK. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema, LoggingMessageNotificationSchema, SetLevelRequestSchema, McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { readCollectorConfig, type CollectorConfig } from "../../packages/bridge/src/collector.js";

const explicit = process.env.HYPERCRAWL_COLLECTOR_CONFIG;
const path = explicit ?? join(homedir(), ".config/hypercrawl/collector.json");
let config: CollectorConfig;
try { config = await readCollectorConfig(path); }
catch (error) {
  if (explicit === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") {
    const child = spawn("/usr/bin/python3", [fileURLToPath(new URL("./remote-stdio.py", import.meta.url))], { stdio: "inherit" });
    process.once("SIGTERM", () => child.kill("SIGTERM"));
    process.once("SIGINT", () => child.kill("SIGINT"));
    child.once("error", () => { console.error("HyperCrawl legacy launcher could not start"); process.exit(1); });
    child.once("exit", code => process.exit(code ?? 1));
    await new Promise<void>(() => {});
  }
  console.error("Invalid Collector configuration (credentials omitted)"); process.exit(1);
}

let server: Server | undefined;
type Connection = { client: Client; transport: StreamableHTTPClientTransport; close(): Promise<void> };
let connection: Promise<Connection> | undefined;
let stopping = false;
let serverName: string | undefined;

function connect(): Promise<Connection> {
  if (stopping) return Promise.reject(new Error("HyperCrawl connection is closing"));
  if (connection) return connection;
  const pending = (async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${config.port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${config.token}` }, redirect: "error" },
    });
    const client = new Client({ name: "hypercrawl-local-peer", version: "1.0.0" });
    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      try { await transport.terminateSession(); }
      finally { await client.close(); }
    })();
    client.onclose = () => { if (connection === pending) connection = undefined; };
    client.setNotificationHandler(LoggingMessageNotificationSchema, notification => server?.notification(notification));
    try {
      await client.connect(transport);
      const info = client.getServerVersion();
      if (!info || (serverName && info.name !== serverName)) throw new Error("Unexpected HyperCrawl server identity");
      serverName = info.name;
      if (stopping) throw new Error("HyperCrawl connection is closing");
      return { client, transport, close };
    } catch (error) {
      await close().catch(() => {});
      throw error;
    }
  })();
  connection = pending;
  void pending.catch(() => { if (connection === pending) connection = undefined; });
  return pending;
}

/** A broker restart loses HTTP sessions, not the downstream stdio connection. */
async function forward<T>(run: (client: Client) => Promise<T>, replay: boolean): Promise<T> {
  const pending = connect();
  const current = await pending;
  try { return await run(current.client); }
  catch (error) {
    // Only this explicit pre-dispatch rejection is a known lost session. Never
    // replay a timed-out request or a tool that might already have had effects.
    if (!(error instanceof Error) || (error as { code?: number }).code !== 404
      || !error.message.includes("mcp_session_not_found")) throw error;
    if (connection === pending) connection = undefined;
    await current.close().catch(() => {});
    const restored = await connect();
    if (replay) return run(restored.client);
    throw new McpError(ErrorCode.InternalError,
      "HyperCrawl session restored after expiry. The rejected tool was not replayed; retry only if it does not depend on an earlier browser session.");
  }
}

let closed: Promise<void> | undefined;
const close = () => closed ??= (async () => {
  stopping = true;
  try { await server?.close(); }
  finally { await connection?.then(peer => peer.close()).catch(() => {}); }
})();
const stop = () => { void close().then(() => process.exit(0), () => process.exit(1)); };
process.once("SIGTERM", stop); process.once("SIGINT", stop); process.once("SIGHUP", stop); process.stdin.once("end", stop);

try {
  const upstream = (await connect()).client;
  const info = upstream.getServerVersion();
  if (!info) throw new Error("Missing HyperCrawl server identity");
  server = new Server(info, { capabilities: { tools: {}, logging: {} }, instructions: upstream.getInstructions() });
  server.setRequestHandler(ListToolsRequestSchema, request => forward(client => client.listTools(request.params), true));
  server.setRequestHandler(SetLevelRequestSchema, request => forward(client => client.setLoggingLevel(request.params.level), true));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => CallToolResultSchema.parse(
    await forward(client => client.callTool(request.params, undefined, {
      signal: extra.signal, timeout: 2_147_483_647,
      onprogress: progress => {
        const progressToken = request.params._meta?.progressToken;
        if (progressToken !== undefined) void extra.sendNotification({ method: "notifications/progress", params: { ...progress, progressToken } }).catch(() => {});
      },
    }), false),
  ));
  await server.connect(new StdioServerTransport());
} catch {
  console.error("HyperCrawl local MCP gateway is unavailable (credentials omitted)");
  await close().catch(() => {}); process.exit(1);
}

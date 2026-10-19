/** Lightweight per-chat MCP peer; protocol cancellation/session handling stays in the SDK. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema, LoggingMessageNotificationSchema, SetLevelRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { readCollectorConfig } from "../../packages/bridge/src/collector.js";

const explicit = process.env.HYPERCRAWL_COLLECTOR_CONFIG;
const path = explicit ?? join(homedir(), ".config/hypercrawl/collector.json");
let config;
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

const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${config.port}/mcp`), {
  requestInit: { headers: { authorization: `Bearer ${config.token}` }, redirect: "error" },
});
const upstream = new Client({ name: "hypercrawl-local-peer", version: "1.0.0" });
let server: Server | undefined;
let closed: Promise<void> | undefined;
const close = () => closed ??= (async () => {
  try { await server?.close(); }
  finally { try { await transport.terminateSession(); } finally { await upstream.close(); } }
})();
const stop = () => { void close().then(() => process.exit(0), () => process.exit(1)); };
process.once("SIGTERM", stop); process.once("SIGINT", stop); process.once("SIGHUP", stop); process.stdin.once("end", stop);

try {
  await upstream.connect(transport);
  const info = upstream.getServerVersion();
  if (!info) throw new Error("Missing HyperCrawl server identity");
  server = new Server(info, { capabilities: { tools: {}, logging: {} }, instructions: upstream.getInstructions() });
  upstream.setNotificationHandler(LoggingMessageNotificationSchema, notification => server!.notification(notification));
  server.setRequestHandler(ListToolsRequestSchema, request => upstream.listTools(request.params));
  server.setRequestHandler(SetLevelRequestSchema, request => upstream.setLoggingLevel(request.params.level));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => CallToolResultSchema.parse(
    await upstream.callTool(request.params, undefined, {
      signal: extra.signal, timeout: 2_147_483_647,
      onprogress: progress => {
        const progressToken = request.params._meta?.progressToken;
        if (progressToken !== undefined) void extra.sendNotification({ method: "notifications/progress", params: { ...progress, progressToken } }).catch(() => {});
      },
    }),
  ));
  await server.connect(new StdioServerTransport());
} catch {
  console.error("HyperCrawl local MCP gateway is unavailable (credentials omitted)");
  await close().catch(() => {}); process.exit(1);
}

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ImplementationSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Implementation, Tool } from "@modelcontextprotocol/sdk/types.js";
import { constants } from "node:fs";
import { open, rename, unlink, lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export interface ToolCatalog { serverInfo: Implementation; tools: Tool[] }
export type RemoteClient = Pick<Client, "callTool" | "listTools" | "getServerVersion" | "close" | "transport" | "onclose" | "ping">;

/** Only this process owns a VM engine; chat initialization never starts one. */
export async function connectRemote(configPath: string, signal?: AbortSignal): Promise<Client> {
  const transport = new StdioClientTransport({
    command: "/usr/bin/python3",
    args: [fileURLToPath(new URL("../../../deploy/collector/remote-stdio.py", import.meta.url))],
    env: { ...getDefaultEnvironment(), ...Object.fromEntries(["SSH_AUTH_SOCK", "TMPDIR", "CLOUDSDK_CONFIG"].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : [])), HYPERCRAWL_COLLECTOR_CONFIG: configPath },
    stderr: "pipe",
  });
  transport.stderr?.on("data", chunk => {
    const text = String(chunk);
    if (text.includes("capacity is full")) console.error("HyperCrawl remote capacity is full");
    else if (text.includes("connection failed")) console.error("HyperCrawl remote connection failed (credentials omitted)");
  });
  const client = new Client({ name: "hypercrawl-collector-peer", version: "1.0.0" });
  try { await client.connect(transport, { signal, timeout: 20_000 }); return client; }
  catch (error) { await client.close().catch(() => {}); throw error; }
}

function parseCatalog(value: unknown): ToolCatalog {
  const input = z.object({ serverInfo: z.unknown(), tools: z.array(z.unknown()).max(256) }).strict().parse(value);
  const serverInfo = ImplementationSchema.parse(input.serverInfo);
  const { tools } = ListToolsResultSchema.parse({ tools: input.tools });
  if (serverInfo.name !== "hypercrawl" || !tools.some(tool => tool.name === "hypercrawl_linkedin_read") ||
    new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error("Invalid HyperCrawl tool catalog");
  return { serverInfo, tools };
}

/** Catalog contains schemas only; it must come from a successful real discovery. */
export async function readToolCatalog(path: string): Promise<ToolCatalog> {
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 || stat.size > 2 * 1024 * 1024) {
      throw new Error("Invalid tool catalog file permissions or size");
    }
    return parseCatalog(JSON.parse(await file.readFile("utf8")));
  } catch { throw new Error("HyperCrawl tool catalog is missing or invalid; refresh it with cache-catalog.ts"); }
  finally { await file?.close(); }
}

export async function refreshToolCatalog(configPath: string, path: string, createClient = connectRemote): Promise<ToolCatalog> {
  const directory = await lstat(dirname(path));
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o022)) throw new Error("Invalid catalog directory permissions");
  const client = await createClient(configPath);
  try {
    const tools: Tool[] = []; const cursors = new Set<string>(); let cursor: string | undefined;
    do {
      const result = await client.listTools(cursor ? { cursor } : undefined);
      tools.push(...result.tools); cursor = result.nextCursor;
      if (tools.length > 256 || (cursor && cursors.has(cursor))) throw new Error("Invalid tool catalog pagination");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    const catalog = parseCatalog({ serverInfo: client.getServerVersion(), tools });
    const serialized = JSON.stringify(catalog);
    if (Buffer.byteLength(serialized) > 2 * 1024 * 1024) throw new Error("Tool catalog exceeds size limit");
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try { await file.chmod(0o600); await file.writeFile(serialized); await file.sync(); }
      finally { await file.close(); }
      await rename(temporary, path);
    } finally { await unlink(temporary).catch(() => {}); }
    return catalog;
  } finally { await client.close(); }
}

/**
 * In-process start-up profile of the stdio MCP server of one checkout (S2).
 *
 *   tsx bench/exp/server-start-profile.ts <checkout-root> [toolset]
 *
 * Does what packages/hypercrawl-mcp/src/index.ts does (engine check, LLM notice,
 * createStdioServer; the engine check off-thread where the checkout has it), then drives initialize -> tools/list -> hypercrawl_status over an
 * in-memory transport, printing one JSON line of phase times (ms since this script began).
 * Run it with `node --cpu-prof` for a CPU profile; the process exits right after the call so
 * the profile is written. Needs DATABASE_URL for the status call.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const t0 = performance.now();
const ms = () => Math.round(performance.now() - t0);

async function main(): Promise<void> {
  const root = process.argv[2];
  if (!root) throw new Error("usage: server-start-profile.ts <checkout-root> [toolset]");
  if (process.argv[3]) process.env.HYPERCRAWL_TOOLSETS = process.argv[3];
  const phases: Record<string, number> = {};
  const mod = (await import(pathToFileURL(join(root, "packages/hypercrawl-mcp/src/server.ts")).href)) as {
    createStdioServer: (env: NodeJS.ProcessEnv) => { connect: (t: unknown) => Promise<void> };
    enginesStatus: () => unknown[];
    enginesStatusOffThread?: () => Promise<unknown[]>;
    llmStartupNotice: (env: NodeJS.ProcessEnv) => string | undefined;
  };
  phases.imported = ms();
  if (mod.enginesStatusOffThread) void mod.enginesStatusOffThread();
  else mod.enginesStatus();
  mod.llmStartupNotice(process.env);
  phases.enginesChecked = ms();
  const server = mod.createStdioServer(process.env);
  phases.serverBuilt = ms();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "server-start-profile", version: "1.0.0" });
  await client.connect(b);
  phases.initialized = ms();
  const tools = await client.listTools();
  phases.listed = ms();
  const r = await client.callTool({ name: "hypercrawl_status", arguments: {} });
  phases.firstCall = ms();
  const text = Array.isArray(r.content) ? (r.content as Array<{ text?: string }>).map((c) => c.text ?? "").join(" ") : "";
  console.log(JSON.stringify({ root, tools: tools.tools.length, isError: r.isError === true, text: text.slice(0, 80), phases }));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });

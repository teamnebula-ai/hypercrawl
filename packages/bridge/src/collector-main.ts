import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readCollectorConfig, startCollectorBroker } from "./collector.js";
import { createCollectorMcpGateway } from "./mcp-gateway.js";
import { createLinkedInLocalEngine } from "./linkedin-local.js";
import { connectRemote, readToolCatalog } from "./collector-mcp-remote.js";

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--config")) {
  console.error("Usage: node --import tsx packages/bridge/src/collector-main.ts [--config PATH]");
  process.exit(1);
}
try {
  const path = args[1] ?? process.env.HYPERCRAWL_COLLECTOR_CONFIG ?? join(homedir(), ".config/hypercrawl/collector.json");
  const config = await readCollectorConfig(path);
  const catalog = await readToolCatalog(join(dirname(path), "tool-catalog.json")).catch(() => undefined);
  if (!catalog) console.error("Collector page broker is available; MCP catalog must be refreshed before using the local MCP gateway");
  const broker = await startCollectorBroker(config, {
    ...(catalog ? { mcp: read => createCollectorMcpGateway(catalog, read, signal => connectRemote(path, signal)) } : {}),
    ...(config.linkedinMcp ? { linkedin: login => createLinkedInLocalEngine(config.linkedinMcp!, { login }) } : {}),
  });
  console.error(`HyperCrawl Collector listening on 127.0.0.1:${broker.port}`);
  const stop = () => { void broker.stop().then(() => process.exit(0), () => process.exit(1)); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch {
  console.error("Collector could not start; check the config file permissions, extension ID, and local port");
  process.exit(1);
}

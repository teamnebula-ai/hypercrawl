import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readCollectorConfig } from "./collector.js";
import { refreshToolCatalog } from "./collector-mcp-remote.js";

const path = process.argv[2] ?? process.env.HYPERCRAWL_COLLECTOR_CONFIG ?? join(homedir(), ".config/hypercrawl/collector.json");
try {
  await readCollectorConfig(path);
  const catalog = await refreshToolCatalog(path, join(dirname(path), "tool-catalog.json"));
  console.error(`HyperCrawl catalog refreshed: ${catalog.tools.length} tools`);
} catch {
  console.error("Could not refresh HyperCrawl tool catalog; check SSH and remote client capacity (credentials omitted)");
  process.exitCode = 1;
}

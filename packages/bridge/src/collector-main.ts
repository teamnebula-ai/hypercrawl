import { homedir } from "node:os";
import { join } from "node:path";
import { readCollectorConfig, startCollectorBroker } from "./collector.js";

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--config")) {
  console.error("Usage: node --import tsx packages/bridge/src/collector-main.ts [--config PATH]");
  process.exit(1);
}
try {
  const config = await readCollectorConfig(args[1] ?? process.env.HYPERCRAWL_COLLECTOR_CONFIG ?? join(homedir(), ".config/hypercrawl/collector.json"));
  const broker = await startCollectorBroker(config);
  console.error(`HyperCrawl Collector listening on 127.0.0.1:${broker.port}`);
  const stop = () => { void broker.stop().then(() => process.exit(0)); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch {
  console.error("Collector could not start; check the config file permissions, extension ID, and local port");
  process.exit(1);
}

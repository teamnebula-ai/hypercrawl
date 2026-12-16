/**
 * npm run bench:extension [-- --runs 20] [--extension <unpacked folder>] [--json]
 * Error rate and times of the Chrome extension's saves and scrapes. Exits 1 when any flow failed.
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { runExtensionFlows } from "./flows.js";

const { values } = parseArgs({ options: { runs: { type: "string", default: "20" }, extension: { type: "string" }, json: { type: "boolean", default: false } } });
const iterations = Number(values.runs);
if (!Number.isInteger(iterations) || iterations < 1) throw new Error("--runs must be a positive whole number");
const log = console.error;
console.error = (...args: unknown[]) => { if (!/^(\[hypercrawl:extension\]|hypercrawl: session)/.test(String(args[0]))) log(...args); };
const report = await runExtensionFlows({ iterations, ...(values.extension ? { extensionDir: resolve(values.extension) } : {}) });
if (values.json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`Collector ${report.extension}\n`);
  console.table(Object.fromEntries(Object.entries(report.flows).map(([name, f]) => [name, { runs: f.runs, "error rate": `${Math.round(f.errorRate * 100)}%`, "p50 ms": f.p50Ms ?? "none worked", "p95 ms": f.p95Ms ?? "none worked" }])));
  for (const [name, f] of Object.entries(report.flows)) for (const e of f.errors) console.log(`${name}: ${e}`);
  console.log("\nWhat the popup says when a save is refused:");
  for (const [name, text] of Object.entries(report.messages)) console.log(`  ${name}: ${text}`);
}
process.exit(Object.values(report.flows).some((f) => f.failed > 0) ? 1 : 0);

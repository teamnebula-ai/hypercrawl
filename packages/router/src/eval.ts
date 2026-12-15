/**
 * Offline router evaluation: `npm run eval -w @hypercrawl/router -- [requests] [seed...]`.
 * Prints the v0 / v1 / always-cheapest / always-most-reliable table on the
 * synthetic DEFAULT_SCENARIO for each seed. No network, no model calls.
 */
import { DEFAULT_SCENARIO, compareRouters, formatSimTable } from "./sim.js";

const [requestsArg, ...seedArgs] = process.argv.slice(2);
const requests = Number(requestsArg ?? 5000);
const seeds = seedArgs.length ? seedArgs.map(Number) : [2026];
for (const seed of seeds) {
  const rows = await compareRouters({ hosts: DEFAULT_SCENARIO, requests, seed });
  console.log(`\nseed ${seed}, ${requests} requests, ${DEFAULT_SCENARIO.length} hosts\n`);
  console.log(formatSimTable(rows));
}

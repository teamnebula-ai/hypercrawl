/**
 * Sum metered bytes per day and workload from HyperCrawl logs.
 *
 *   journalctl -u hypercrawl.service --since "7 days ago" | npx tsx scripts/proxy-bytes-rollup.ts
 *   gcloud logging read 'textPayload:"[hypercrawl:proxy-bytes]"' --project teamnebula-ai \
 *     --freshness 7d --format='value(textPayload)' | npx tsx scripts/proxy-bytes-rollup.ts
 *
 * Reads any text on stdin and keeps only `[hypercrawl:proxy-bytes]` lines. Prints one
 * tab-separated row per (day, tenant, tool, feature), largest first. "unmeasured" counts
 * pages with no CDP byte count, whose bytes are missing from the MB column.
 */
import { createInterface } from "node:readline";
import { parseProxyUsageLine, rollupProxyUsage, type ProxyUsageLine } from "@hypercrawl/core";

const lines: ProxyUsageLine[] = [];
for await (const text of createInterface({ input: process.stdin })) {
  const line = parseProxyUsageLine(text);
  if (line) lines.push(line);
}
const rows = rollupProxyUsage(lines);
console.log(["day", "tenant", "tool", "feature", "MB_down", "MB_up_est", "pages", "unmeasured"].join("\t"));
for (const r of rows) {
  console.log([r.day, r.tenant, r.tool, r.feature, (r.bytesDown / 1e6).toFixed(2), (r.bytesUpEstimate / 1e6).toFixed(3), r.pages, r.unmeasured].join("\t"));
}
const total = rows.reduce((a, r) => a + r.bytesDown, 0);
console.log(`total\t\t\t\t${(total / 1e6).toFixed(2)}\t\t${lines.length}\t`);

/**
 * Copy tenants, users, API keys, platform accounts and Instagram receipts from
 * the Cloud Run database into the VM database (ENG-2096). Dry run by default.
 *
 *   SOURCE_DATABASE_URL=...  (Cloud Run: secret hypercrawl-cloudrun-runtime-database-url, project teamnebula-ai)
 *   TARGET_DATABASE_URL=...  (VM: secret hypercrawl-database-url, project hypercrawl-neb)
 *   SOURCE_SESSION_ENC_KEY=... (secret hypercrawl-session-enc-key, project teamnebula-ai)
 *   TARGET_SESSION_ENC_KEY=... (secret hypercrawl-session-enc-key, project hypercrawl-neb)
 *   npx tsx scripts/merge-cloudrun-into-vm.ts            # dry run: counts and conflicts, no writes
 *   npx tsx scripts/merge-cloudrun-into-vm.ts --apply    # one transaction on the target
 *
 * Runs as hypercrawl_service on both sides (MERGE_ROLE overrides; empty disables).
 * Exit code 2 when conflicts block the copy. Connection strings and keys are never printed.
 */
import { Client } from "pg";
import { applyMerge, formatPlan, planMerge } from "../packages/registry/src/merge-cloudrun.js";
import { parseKey } from "../packages/registry/src/crypto.js";

const args = new Set(process.argv.slice(2));
const unknown = [...args].filter((a) => a !== "--apply" && a !== "--dry-run");
if (unknown.length || (args.has("--apply") && args.has("--dry-run"))) {
  console.error("usage: merge-cloudrun-into-vm.ts [--dry-run | --apply]");
  process.exit(64);
}
const apply = args.has("--apply");

function url(name: string): string {
  const raw = process.env[name];
  if (!raw) throw new Error(`${name} is required`);
  // TLS comes from the explicit `ssl` option below (certificate and host verified,
  // like sslmode=verify-full), so URL parameters cannot weaken it.
  const u = new URL(raw);
  for (const p of ["sslmode", "sslrootcert", "channel_binding"]) u.searchParams.delete(p);
  return u.toString();
}

const keys = {
  source: parseKey(process.env.SOURCE_SESSION_ENC_KEY, "SOURCE_SESSION_ENC_KEY"),
  target: parseKey(process.env.TARGET_SESSION_ENC_KEY, "TARGET_SESSION_ENC_KEY"),
};
const role = process.env.MERGE_ROLE ?? "hypercrawl_service";
const source = new Client({ connectionString: url("SOURCE_DATABASE_URL"), ssl: { rejectUnauthorized: true } });
const target = new Client({ connectionString: url("TARGET_DATABASE_URL"), ssl: { rejectUnauthorized: true } });
await source.connect();
await target.connect();
try {
  const opts = role ? { role } : {};
  const plan = apply ? await applyMerge(source, target, keys, opts) : await planMerge(source, target, keys, opts);
  console.log(formatPlan(plan));
  if (plan.blocked) process.exitCode = 2;
} finally {
  await source.end();
  await target.end();
}

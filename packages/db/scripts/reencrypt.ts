/**
 * reencrypt.ts — rotate stored credentials to the current encryption key.
 *
 *   HYPERCRAWL_ENC_KEYS="k2:<new>,k1:<old>" DATABASE_URL=... npm run db:reencrypt --workspace @hypercrawl/db
 *   ... -- --dry-run      count what would change, write nothing
 *   ... -- --to-legacy    rollback: rewrite to the pre-keyring v1 format under SESSION_ENC_KEY
 *
 * Rotation: put the new key FIRST in HYPERCRAWL_ENC_KEYS and keep the old one
 * after it, deploy, run this script until it reports 0 failed, then remove the
 * old key. Runs as the service role (cross-tenant maintenance).
 */

import { closeDb, getDb } from "../src/client.js";
import { reencryptAll } from "../../registry/src/reencrypt.js";

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const report = await reencryptAll(getDb(), { dryRun: args.has("--dry-run"), toLegacy: args.has("--to-legacy") });
  console.log(JSON.stringify(report, null, 2));
  const failed = report.sessions.failed + report.accountStates.failed + report.accountProxies.failed + report.webhookSecrets.failed;
  if (failed > 0) {
    console.error(`ERROR: ${failed} credential(s) did not decrypt with the configured keyring; they were left unchanged.`);
    process.exitCode = 1;
  }
}

main()
  .catch((error: unknown) => {
    // Never print driver errors verbatim: they can carry credentials or SQL values.
    console.error(`ERROR: re-encryption failed (${error instanceof Error ? error.name : "unknown error"})`);
    process.exitCode = 1;
  })
  .finally(() => closeDb().catch(() => {}));

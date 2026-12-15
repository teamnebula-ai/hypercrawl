/**
 * P7.3 offline measurement: every action script against its loopback fixture
 * site in a real Chromium. Per script: N confirm runs on v1, N on the minor
 * redesign, N on the major redesign; every successful run is replayed with the
 * same inputs (same idempotency store) and once more with an EMPTY store (the
 * on-page duplicate check alone). Ground truth is each site's receipts log.
 * Nothing leaves 127.0.0.1; no account is involved.
 *
 * With --receipts-db <url> (a migrated scratch database whose tenants table has a
 * row "A") the receipts are the server's durable store (Postgres, tenant "A"), and
 * each success is also replayed through a NEW store instance over the same database:
 * what a restarted server or a second replica sees.
 *
 *   npx tsx bench/exp/action-scripts.ts [--runs 20] [--out file.json] [--receipts-db postgres://...]
 *
 * Needs a Chromium (EGRESS_TEST_CHROMIUM or a Playwright cache).
 */
import { writeFileSync } from "node:fs";
import { createPlaywrightDriver } from "@hypercrawl/browser";
import {
  InMemoryIdempotencyStore, type IdempotencyStore, authorScript, fromPageDriver, interpretLoginCheck, libraryEntry, runScript, type RunResult,
} from "@hypercrawl/scripts";
import { launchTestChromium } from "../../packages/scripts/src/chromium-test-helpers.js";
import { FIXTURE_CASES } from "../../packages/scripts/src/__fixtures__/sites/harness.js";
import { startSite, type SiteVariant } from "../../packages/scripts/src/__fixtures__/sites/server.js";
import type { AppSite } from "../../packages/scripts/src/__fixtures__/sites/app-site.js";
import { pgTenantRunner, tenantReceiptStore } from "../../packages/mcp-server/src/script-receipts.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const N = Number(arg("runs") ?? 20);
const RECEIPTS_DB = arg("receipts-db");
if (RECEIPTS_DB) process.env.DATABASE_URL = RECEIPTS_DB;
/** A new store object each call; with --receipts-db they all share one database (a restart). */
const newStore = (): IdempotencyStore => (RECEIPTS_DB ? tenantReceiptStore(pgTenantRunner) : new InMemoryIdempotencyStore());
const SCOPE = RECEIPTS_DB ? "A" : "default";
/** Texts unique to this measurement, so a durable store never sees an earlier run's keys. */
const RUN_TAG = RECEIPTS_DB ? `-${Date.now().toString(36)}` : "";

interface Row {
  script: string;
  variant: SiteVariant | "logged_out";
  n: number;
  expected: string;
  ok: number;
  verifiedPermalink: number;
  healed: number;
  replays: number;
  replayDuplicates: number;
  emptyStoreReplays: number;
  emptyStoreDuplicates: number;
  /** The empty-store replay committed a second time (no on-page evidence of the first). */
  emptyStoreReposts: number;
  /** --receipts-db: replay through a new store instance over the same database. */
  restartReplays: number;
  restartDuplicates: number;
  restartReposts: number;
  duplicateReceipts: number;
  failures: string[];
  msP50: number;
}

/** A run that hangs counts as a failure instead of stalling the whole measurement. */
function within<T>(ms: number, p: Promise<T>): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`no result within ${ms} ms`)), ms))]);
}

const p50 = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : 0);

async function main() {
  const { browser } = await launchTestChromium();
  if (!browser) throw new Error("no Chromium");
  const page = await browser.newPage();
  const driver = fromPageDriver(createPlaywrightDriver(page));
  const rows: Row[] = [];

  for (const c of FIXTURE_CASES) {
    const running = await startSite(c.makeSite());
    const entry = libraryEntry(c.scriptId)!;
    const script = await authorScript(entry, driver, { base: running.base, host: "127.0.0.1", inputs: c.authorInputs(running.base) });
    const store = newStore();
    const login = entry.intent === "login_check";
    const variants: Array<SiteVariant | "logged_out"> = login ? ["v1", "minor", "major", "logged_out"] : ["v1", "minor", "major"];

    for (const variant of variants) {
      running.site.variant = variant === "logged_out" ? "v1" : variant;
      if (login) (running.site as AppSite).loggedIn = variant !== "logged_out";
      const expected = variant === "major" ? "needs_reauthoring" : variant === "logged_out" ? "logged_out" : login ? "logged_in" : "succeeded";
      const row: Row = { script: c.scriptId, variant, n: N, expected, ok: 0, verifiedPermalink: 0, healed: 0, replays: 0, replayDuplicates: 0,
        emptyStoreReplays: 0, emptyStoreDuplicates: 0, emptyStoreReposts: 0, restartReplays: 0, restartDuplicates: 0, restartReposts: 0,
        duplicateReceipts: 0, failures: [], msP50: 0 };
      const ms: number[] = [];
      for (let i = 0; i < N; i++) {
        const inputs = c.inputs(running.base, i, `${variant}${RUN_TAG}`);
        const t0 = Date.now();
        let r: RunResult;
        try {
          r = await within(60000, runScript(script, inputs, { driver, mode: login ? "dry_run" : "confirm", store, scope: SCOPE }));
        } catch (err) {
          row.failures.push(`#${i}: threw ${(err as Error).message}`);
          continue;
        }
        ms.push(Date.now() - t0);
        let outcome: string = r.status;
        if (login) outcome = (await interpretLoginCheck(entry, r, driver)).state;
        if (outcome === expected) row.ok++;
        else row.failures.push(`#${i}: ${outcome}${r.status === "failed" ? ` (${r.failure.kind}: ${r.failure.message.slice(0, 120)})` : ""}`);
        if (r.status === "succeeded") {
          if (r.healed) row.healed++;
          if (c.permalinkOk(running.site, running.base, r.resultUrl, inputs)) row.verifiedPermalink++;
          if (!login) {
            row.replays++;
            const again = await within(60000, runScript(script, inputs, { driver, mode: "confirm", store, scope: SCOPE }));
            if (again.status === "duplicate") row.replayDuplicates++;
            // Ground truth after the same-key replay: the site must still hold exactly one.
            if (c.receiptsFor(running.site, inputs) > 1) row.duplicateReceipts++;
            row.emptyStoreReplays++;
            const fresh = await within(60000, runScript(script, inputs, { driver, mode: "confirm", store: new InMemoryIdempotencyStore() }));
            if (fresh.status === "duplicate") row.emptyStoreDuplicates++;
            else if (c.receiptsFor(running.site, inputs) > 1) row.emptyStoreReposts++;
            if (RECEIPTS_DB) {
              row.restartReplays++;
              const before = c.receiptsFor(running.site, inputs);
              const restarted = await within(60000, runScript(script, inputs, { driver, mode: "confirm", store: newStore(), scope: SCOPE }));
              if (restarted.status === "duplicate") row.restartDuplicates++;
              if (c.receiptsFor(running.site, inputs) > before) row.restartReposts++;
            }
          }
        }
        process.stderr.write(`${c.scriptId} ${variant} #${i} ${outcome} ${Date.now() - t0}ms\n`);
      }
      row.msP50 = p50(ms);
      rows.push(row);
    }
    await running.close();
  }
  await browser.close();
  if (RECEIPTS_DB) await (await import("@hypercrawl/db")).closeAppDb();

  console.log(`| script | variant | n | expected | success | verified permalink | healed | replay dup (same key) | dup receipts (same key) | empty-store replay: dup / reposted | restart replay (durable store): dup / reposted | p50 ms |`);
  console.log(`|---|---|---|---|---|---|---|---|---|---|---|---|`);
  for (const r of rows) {
    const restart = RECEIPTS_DB ? `${r.restartDuplicates}/${r.restartReplays} / ${r.restartReposts}` : "-";
    console.log(`| ${r.script} | ${r.variant} | ${r.n} | ${r.expected} | ${r.ok}/${r.n} | ${r.verifiedPermalink} | ${r.healed} | ${r.replayDuplicates}/${r.replays} | ${r.duplicateReceipts} | ${r.emptyStoreDuplicates}/${r.emptyStoreReplays} / ${r.emptyStoreReposts} | ${restart} | ${r.msP50} |`);
    for (const f of r.failures.slice(0, 3)) console.log(`  - ${f}`);
  }
  const out = arg("out");
  if (out) writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), runsPerVariant: N, rows }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

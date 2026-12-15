/**
 * Action-script receipts (the runtime's idempotency records) must outlive the
 * process: a confirm:true replay after a restart, or on a second replica, must
 * find the earlier claim. With a database configured the server keeps them in
 * hypercrawl.script_action_receipts, each call inside the tenant's RLS context.
 */
import { describe, expect, it } from "vitest";
import { InMemoryIdempotencyStore, type Queryable } from "@hypercrawl/scripts";
import { defaultScriptReceiptStore, pgTenantRunner, tenantReceiptStore, type TenantQueryRunner } from "./script-receipts.js";

/** A stand-in for the receipts table: answers the three statements PostgresIdempotencyStore sends. */
function fakeTable() {
  const rows = new Map<string, Record<string, unknown>>();
  const tenants: string[] = [];
  let current = "";
  const q: Queryable = {
    async query(text, values = []) {
      const [scope, key] = values as [string, string];
      if (scope !== current) throw new Error(`row for ${scope} outside tenant context ${current}`);
      const id = `${scope}\u0000${key}`;
      if (/^\s*SELECT/.test(text)) return { rows: rows.has(id) ? [rows.get(id)!] : [] };
      if (/^\s*INSERT/.test(text)) {
        if (rows.has(id)) return { rows: [] };
        const now = new Date();
        rows.set(id, { tenant_id: scope, idempotency_key: key, script_id: values[2], script_version: values[3], status: "pending", result: null, created_at: now, updated_at: now });
        return { rows: [{ id: 1 }] };
      }
      if (/^\s*UPDATE/.test(text)) {
        const r = rows.get(id);
        if (!r) return { rows: [] };
        r.status = values[2];
        r.result = values[3] === null ? null : JSON.parse(String(values[3]));
        return { rows: [{ id: 1 }] };
      }
      throw new Error(`unexpected SQL: ${text}`);
    },
  };
  const run: TenantQueryRunner = async (tenant, fn) => {
    tenants.push(tenant);
    current = tenant;
    try {
      return await fn(q);
    } finally {
      current = "";
    }
  };
  return { run, rows, tenants };
}

describe("script receipts across restarts", () => {
  it("a second store over the same table (a restarted server, another replica) sees the claim", async () => {
    const table = fakeTable();
    const before = tenantReceiptStore(table.run);
    expect(await before.claim({ scope: "t", key: "k", scriptId: "reddit.post", scriptVersion: 1 })).toEqual({ claimed: true });
    await before.settle("t", "k", "succeeded", { resultUrl: "https://example.test/p/1" });

    const after = tenantReceiptStore(table.run);
    const again = await after.claim({ scope: "t", key: "k", scriptId: "reddit.post", scriptVersion: 1 });
    expect(again.claimed).toBe(false);
    if (!again.claimed) expect(again.existing).toMatchObject({ status: "succeeded", result: { resultUrl: "https://example.test/p/1" } });
    expect((await after.get("t", "k"))?.status).toBe("succeeded");
    // Every call ran in the tenant's own context (RLS), never across tenants.
    expect(new Set(table.tenants)).toEqual(new Set(["t"]));
    expect(await after.get("u", "k")).toBeNull();
  });

  it("the server keeps receipts in Postgres whenever a database is configured", () => {
    for (const env of [{ DATABASE_URL: "postgres://db.invalid/x" }, { APP_DATABASE_URL: "postgres://db.invalid/x" }]) {
      const s = defaultScriptReceiptStore(env);
      expect(s).toBeDefined();
      expect(s).not.toBeInstanceOf(InMemoryIdempotencyStore);
    }
    expect(defaultScriptReceiptStore({})).toBeUndefined();
  });
});

/**
 * Against a real migrated database (migration 0028, FORCE RLS). Opt in with
 * HYPERCRAWL_TEST_RECEIPTS_DATABASE_URL pointing at a scratch database whose
 * tenants table has a row "A"; skipped otherwise.
 */
const PG = process.env.HYPERCRAWL_TEST_RECEIPTS_DATABASE_URL;
describe.skipIf(!PG)("script receipts in Postgres (opt-in)", () => {
  it("claims once per tenant and key, across store instances", async () => {
    process.env.DATABASE_URL = PG;
    const key = `k-${Date.now()}`;
    const a = tenantReceiptStore(pgTenantRunner);
    expect(await a.claim({ scope: "A", key, scriptId: "form.contact", scriptVersion: 1 })).toEqual({ claimed: true });
    await a.settle("A", key, "succeeded", { resultUrl: "https://example.test/thanks/1" });
    const b = tenantReceiptStore(pgTenantRunner);
    const again = await b.claim({ scope: "A", key, scriptId: "form.contact", scriptVersion: 1 });
    expect(again.claimed).toBe(false);
    if (!again.claimed) expect(again.existing.status).toBe("succeeded");
    const { closeAppDb } = await import("@hypercrawl/db");
    await closeAppDb();
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { sql } from "drizzle-orm";
import { withTenantContext } from "@hypercrawl/db";
import { WebhookStore } from "./webhooks.js";
import type { ValidatedWebhookUrl } from "./webhook-url-guard.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

// Webhook signing secrets are sealed at rest (crypto.ts keyring).
process.env.SESSION_ENC_KEY ??= Buffer.alloc(32, 9).toString("base64");

vi.mock("node:dns/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:dns/promises")>(), lookup: vi.fn(),
}));

const settings = { event: "run.succeeded" as const, url: "https://1.1.1.1/hook", secret: "test-secret" };
const dnsLookup = vi.mocked(lookup as (hostname: string, options: { all: true }) => Promise<LookupAddress[]>);
describe.skipIf(!hasContainerRuntime())("WebhookStore restricted subscriptions", () => {
  let env: RuntimeTestEnv, store: WebhookStore;
  beforeAll(async () => { env = await startRuntimeTestDb(); store = new WebhookStore(env.db); }, 180_000);
  beforeEach(async () => {
    await env.admin.query("DELETE FROM hypercrawl.webhooks; UPDATE hypercrawl.tenants SET deleted_at=NULL");
    dnsLookup.mockReset();
    dnsLookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  });
  afterAll(async () => { await stopRuntimeTestDb(env); });

  async function observeWait(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      await env.admin.query("SELECT pg_stat_clear_snapshot()");
      const result = await env.admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename='runtime_test_login' AND wait_event_type='Lock'");
      if (result.rows[0].n > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("Native runtime lock wait was not observed");
  }

  it("uses the actual restricted login and returns public fields without the signing secret", async () => {
    expect((await env.db.execute(sql`SELECT current_user AS role, session_user AS login,
      (SELECT rolsuper FROM pg_roles WHERE rolname=session_user) AS superuser,
      (SELECT rolbypassrls FROM pg_roles WHERE rolname=session_user) AS bypass`)).rows)
      .toEqual([{ role: "hypercrawl_service", login: "runtime_test_login", superuser: false, bypass: false }]);
    const row = await new WebhookStore().create("A", settings);
    expect(row).toMatchObject({ tenantId: "A", event: settings.event, url: settings.url, enabled: true });
    expect(row).not.toHaveProperty("secret");
    expect(await store.list("A")).toEqual([row]);
    expect((await store.list("A"))[0]).not.toHaveProperty("secret");
    expect((await store.forEvent("A", settings.event))[0]?.secret).toBe(settings.secret);
  });

  it("creates and lists public fields through the app role while workers retain signing access", async () => {
    const row = await withTenantContext("A", (tx) => new WebhookStore(tx).create("A", settings));
    expect(row).not.toHaveProperty("secret");
    expect(await withTenantContext("A", (tx) => new WebhookStore(tx).list("A"))).toEqual([row]);
    await expect(withTenantContext("A", (tx) => tx.execute(sql`SELECT secret FROM hypercrawl.webhooks`)))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    expect((await store.forEvent("A", settings.event))[0]?.secret).toBe(settings.secret);
  });

  it("pauses, resumes and deletes only the requested tenant's webhook, without the secret", async () => {
    const own = await store.create("A", settings);
    expect(await store.setEnabled("B", own.id, false)).toBeNull();
    expect(await store.delete("B", own.id)).toBe(0);
    const paused = await store.setEnabled("A", own.id, false);
    expect(paused).toMatchObject({ id: own.id, enabled: false });
    expect(paused).not.toHaveProperty("secret");
    expect(await store.forEvent("A", settings.event)).toEqual([]);
    expect((await withTenantContext("A", (tx) => new WebhookStore(tx).setEnabled("A", own.id, true)))?.enabled).toBe(true);
    expect(await withTenantContext("B", (tx) => new WebhookStore(tx).delete("B", own.id))).toBe(0);
    expect(await withTenantContext("A", (tx) => new WebhookStore(tx).delete("A", own.id))).toBe(1);
    expect(await store.list("A")).toEqual([]);
  });

  it("rejects malformed webhook IDs and coerced enabled values before any write", async () => {
    const own = await store.create("A", settings);
    await expect(store.delete("A", "not-a-uuid")).rejects.toThrow(/identifier/);
    await expect(store.setEnabled("A", own.id, "false" as unknown as boolean)).rejects.toThrow(/boolean/);
    expect((await store.list("A"))[0]?.enabled).toBe(true);
  });

  it("selects only enabled subscriptions for the requested tenant and event", async () => {
    const own = await store.create("A", settings);
    await store.create("B", settings);
    await store.create("A", { ...settings, event: "run.failed" });
    await store.create("A", { ...settings, enabled: false });
    expect((await store.forEvent("A", settings.event)).map((row) => row.id)).toEqual([own.id]);
    expect(await store.forEvent("A", "unsupported")).toEqual([]);
    expect(await store.forEvent("missing", settings.event)).toEqual([]);
  });

  it("uses deterministic newest-first pagination through the service client", async () => {
    const older = await store.create("A", settings), newest = await store.create("A", settings);
    await env.admin.query("UPDATE hypercrawl.webhooks SET created_at='2000-01-01' WHERE id=$1", [older.id]);
    await store.create("B", settings);
    expect((await store.list("A", 1)).map((row) => row.id)).toEqual([newest.id]);
  });

  it.each([0, -1, 1.5, NaN, Infinity])("rejects invalid list limit %j", async (limit) => {
    await expect(store.list("A", limit)).rejects.toThrow(/positive integer/);
  });

  it.each([
    { ...settings, event: "unsupported" }, { ...settings, secret: "" },
    { ...settings, secret: " " }, { ...settings, enabled: "false" },
    { ...settings, secret: 1 }, { ...settings, url: null },
  ])("rejects malformed create input %j before persistence", async (input) => {
    await expect(store.create("A", input as unknown as typeof settings)).rejects.toThrow();
    expect(await store.list("A")).toEqual([]);
  });

  it("guards the branded create seam against forged URLs and unsupported events", async () => {
    await expect(store.createValidated("A", { ...settings, url: "https://127.0.0.1/" as ValidatedWebhookUrl })).rejects.toThrow();
    await expect(store.createValidated("A", { ...settings, event: "unsupported" as typeof settings.event,
      url: settings.url as ValidatedWebhookUrl })).rejects.toThrow();
    expect(await store.list("A")).toEqual([]);
    const valid = await store.createValidated("A", { ...settings, url: settings.url as ValidatedWebhookUrl });
    expect(valid.url).toBe(settings.url);
  });

  it("sanitizes a native insert failure without exposing bound signing secrets", async () => {
    await env.admin.query("REVOKE INSERT ON hypercrawl.webhooks FROM hypercrawl_service");
    try {
      const error = await store.create("A", settings).catch((error: Error) => error);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("Webhook subscription could not be stored");
      expect((error as Error).message).not.toContain(settings.secret);
      expect((error as Error).cause).toBeUndefined();
    } finally { await env.admin.query("GRANT INSERT ON hypercrawl.webhooks TO hypercrawl_service"); }
    expect(await store.list("A")).toEqual([]);
  });

  it("rejects unsafe URLs at persistence without reflecting URL credentials", async () => {
    for (const url of ["http://1.1.1.1/", "https://127.0.0.1/", "https://fixture-user:fixture-pass@1.1.1.1/?credential=fixture-value"]) {
      const error = await store.create("A", { ...settings, url }).catch((error: Error) => error);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain("fixture-pass");
      expect((error as Error).message).not.toContain("fixture-value");
    }
    expect(await store.list("A")).toEqual([]);
  });

  it("snapshots event, secret and enabled before awaiting external DNS validation", async () => {
    let release!: (addresses: { address: string; family: number }[]) => void;
    dnsLookup.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const input = { ...settings, event: "run.succeeded" as "run.succeeded" | "run.failed", url: "https://public.example.test/hook", enabled: true };
    const pending = store.create("A", input);
    expect(release).toBeTypeOf("function");
    input.event = "run.failed"; input.secret = "mutated"; input.enabled = false;
    release([{ address: "93.184.216.34", family: 4 }]);
    const row = await pending;
    expect(row).toMatchObject({ event: settings.event, enabled: true });
    expect((await store.forEvent("A", settings.event))[0]?.secret).toBe(settings.secret);
  });

  it("enforces app RLS for reads and both create paths while accepting its own tenant", async () => {
    const row = await store.create("B", settings);
    expect(await withTenantContext("A", (tx) => new WebhookStore(tx).list("B"))).toEqual([]);
    await expect(withTenantContext("A", (tx) => new WebhookStore(tx).forEvent("B", settings.event)))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(withTenantContext("A", (tx) => new WebhookStore(tx).create("B", settings))).rejects.toThrow(/unavailable/);
    await expect(withTenantContext("A", (tx) => new WebhookStore(tx).createValidated("B", { ...settings,
      url: settings.url as ValidatedWebhookUrl }))).rejects.toThrow(/unavailable/);
    expect((await withTenantContext("A", (tx) => new WebhookStore(tx).create("A", settings))).tenantId).toBe("A");
    expect((await store.list("B")).map((hook) => hook.id)).toEqual([row.id]);
  });

  it("hides deleted-tenant reads and rejects missing or deleted-tenant writes", async () => {
    await store.create("A", settings);
    await env.admin.query("UPDATE hypercrawl.tenants SET deleted_at=clock_timestamp() WHERE id='A'");
    expect(await store.list("A")).toEqual([]);
    expect(await store.forEvent("A", settings.event)).toEqual([]);
    for (const tenant of ["A", "missing", "", " "]) await expect(store.create(tenant, settings)).rejects.toThrow(/tenant/);
  });

  it("rejects creation when deletion commits during an observed tenant lock wait", async () => {
    await env.admin.query("BEGIN; UPDATE hypercrawl.tenants SET deleted_at=clock_timestamp() WHERE id='A'");
    const outcome = store.create("A", settings).then(() => null, (error: Error) => error);
    try { await observeWait(); }
    finally { await env.admin.query("COMMIT"); }
    expect((await outcome)?.message).toMatch(/unavailable/);
    expect((await env.admin.query("SELECT count(*)::int AS n FROM hypercrawl.webhooks WHERE tenant_id='A'")).rows[0].n).toBe(0);
  });
});

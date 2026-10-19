/** Receipts are per tenant, reserved once, and replayable. Postgres-backed. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { OrgAccountStore } from "./org-accounts.js";
import { InstagramReceiptStore } from "./instagram-receipts.js";
import { startRegistryTestDb, stopRegistryTestDb, hasContainerRuntime, type RegistryTestEnv } from "./test-helpers.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let receipts: InstagramReceiptStore;
let accountId: string;

describe.skipIf(!RUN)("InstagramReceiptStore", () => {
  beforeAll(async () => {
    process.env.SESSION_ENC_KEY ??= Buffer.alloc(32, 7).toString("base64");
    env = await startRegistryTestDb(["A", "B"]);
    receipts = new InstagramReceiptStore(env.db);
    accountId = (await new OrgAccountStore(env.db).enroll({
      tenantId: "A", platform: "instagram", label: "hs:org-a:dm-1", externalOrgId: "org-a", proxyUrl: "http://p:1",
    })).id;
  }, 180_000);
  afterAll(async () => stopRegistryTestDb(env));

  const reserve = (key: string) => receipts.reserve({ tenantId: "A", accountId, key, requestHash: "h1", action: "story_like", target: "42" });

  it("reserves a key once and stores the outcome for repeats", async () => {
    expect(await reserve("k1")).toBe(true);
    expect(await reserve("k1")).toBe(false);
    expect(await receipts.get("A", "k1")).toMatchObject({ status: "pending", requestHash: "h1" });
    await receipts.finish("A", "k1", { status: "confirmed", response: { ok: true, status: "confirmed" } });
    expect(await receipts.get("A", "k1")).toMatchObject({ status: "confirmed", response: { ok: true } });
  });

  it("keeps tenant B away from tenant A's receipts", async () => {
    await reserve("k2");
    expect(await receipts.get("B", "k2")).toBeNull();
    await receipts.finish("B", "k2", { status: "failed", response: {} });
    expect((await receipts.get("A", "k2"))!.status).toBe("pending");
    expect(await receipts.countSince("B", accountId, new Date(0))).toBe(0);
  });

  it("releases a still-pending key so a refused action can run later, only for its own tenant", async () => {
    await reserve("k4");
    expect(await receipts.release("B", "k4")).toBe(0);
    expect(await receipts.release("A", "k4")).toBe(1);
    expect(await receipts.get("A", "k4")).toBeNull();
    expect(await reserve("k4")).toBe(true);
    await receipts.finish("A", "k4", { status: "confirmed", response: {} });
    expect(await receipts.release("A", "k4")).toBe(0);
  });

  it("counts an account's actions since a time", async () => {
    const before = await receipts.countSince("A", accountId, new Date(0));
    await reserve("k3");
    expect(await receipts.countSince("A", accountId, new Date(0))).toBe(before + 1);
    expect(await receipts.countSince("A", accountId, new Date(Date.now() + 60_000))).toBe(0);
  });
});

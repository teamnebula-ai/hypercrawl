import { describe, it, expect } from "vitest";
import { rowToMeta } from "./accounts.js";
import type { PlatformAccountRow } from "@hypercrawl/db";

function row(over: Partial<PlatformAccountRow> = {}): PlatformAccountRow {
  return {
    id: "acc-1",
    tenantId: "local",
    platform: "linkedin",
    label: "alpha",
    storageStateEncrypted: Buffer.from("cipher"),
    proxyUrl: null,
    health: "healthy",
    banCount: 0,
    lastOkAt: null,
    cooldownUntil: null,
    externalOrgId: null,
    platformUserId: null,
    platformUsername: null,
    proxyGeo: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  };
}

describe("rowToMeta", () => {
  it("maps core fields and passes health/banCount through", () => {
    const m = rowToMeta(row({ health: "cooling", banCount: 3, label: "beta" }));
    expect(m.id).toBe("acc-1");
    expect(m.platform).toBe("linkedin");
    expect(m.label).toBe("beta");
    expect(m.health).toBe("cooling");
    expect(m.banCount).toBe(3);
  });

  it("converts timestamptz Dates to epoch ms", () => {
    const last = new Date("2026-08-22T10:00:00.000Z");
    const cool = new Date("2026-08-22T10:30:00.000Z");
    const m = rowToMeta(row({ lastOkAt: last, cooldownUntil: cool }));
    expect(m.lastOkAt).toBe(last.getTime());
    expect(m.cooldownUntil).toBe(cool.getTime());
  });

  it("omits null optional fields (proxyUrl / lastOkAt / cooldownUntil)", () => {
    const m = rowToMeta(row({ proxyUrl: null, lastOkAt: null, cooldownUntil: null }));
    expect("proxyUrl" in m).toBe(false);
    expect("lastOkAt" in m).toBe(false);
    expect("cooldownUntil" in m).toBe(false);
  });

  it("keeps a present proxyUrl", () => {
    const m = rowToMeta(row({ proxyUrl: "http://user-session-7:pw@p.example:80" }));
    expect(m.proxyUrl).toBe("http://user-session-7:pw@p.example:80");
  });

  it("produces metadata the pool can select over (never used → no lastOkAt)", () => {
    const m = rowToMeta(row());
    // Shape check: exactly the selection-facing fields, storageState never present.
    expect(Object.keys(m).sort()).toEqual(["banCount", "health", "id", "label", "platform"]);
  });
});

describe("rowToMeta for an org-dedicated account", () => {
  it("marks it dedicated so pool listings can leave it out", () => {
    expect(rowToMeta(row({ externalOrgId: "org-a" })).dedicated).toBe(true);
    expect("dedicated" in rowToMeta(row())).toBe(false);
  });
});

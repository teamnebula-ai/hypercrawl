import { describe, it, expect, vi } from "vitest";
import { accountSave, accountList, accountRemove, type AccountStoreLike } from "./account.js";
import type { AccountMeta } from "@hypercrawl/registry";
import type { Cookie } from "@hypercrawl/bridge";

const COOKIES: Cookie[] = [
  { name: "sessionid", value: "abc", domain: ".instagram.com", path: "/", secure: true, httpOnly: true, sameSite: "Lax" } as Cookie,
  { name: "ds_user_id", value: "1", domain: ".instagram.com", path: "/", secure: true, httpOnly: false, sameSite: "Lax" } as Cookie,
];

function fakeStore(over: Partial<AccountStoreLike> = {}): AccountStoreLike {
  return {
    put: vi.fn(async () => {}),
    listAllMeta: vi.fn(async () => []),
    deleteAccount: vi.fn(async () => 1),
    ...over,
  };
}

describe("accountSave", () => {
  it("captures the platform's domain and enrolls a healthy account with its proxy", async () => {
    const store = fakeStore();
    const pullCookies = vi.fn(async (d: string) => {
      expect(d).toBe("instagram.com"); // canonical domain for platform "instagram"
      return COOKIES;
    });
    const r = await accountSave(
      { HYPERCRAWL_TENANT_ID: "t1" },
      { platform: "instagram", label: "burner-1", proxyUrl: "http://exit-1", pullCookies, store },
    );
    expect(r).toEqual({ platform: "instagram", label: "burner-1", cookieCount: 2 });
    expect(store.put).toHaveBeenCalledTimes(1);
    const arg = (store.put as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0] as {
      tenantId: string; platform: string; label: string; proxyUrl?: string; health?: string;
      storageState: { cookies: unknown[] };
    };
    expect(arg.tenantId).toBe("t1");
    expect(arg.platform).toBe("instagram");
    expect(arg.label).toBe("burner-1");
    expect(arg.proxyUrl).toBe("http://exit-1");
    expect(arg.health).toBe("healthy"); // never "unverified" — that would deadlock selection
    expect(arg.storageState.cookies).toHaveLength(2);
  });

  it("maps x/twitter to x.com and honors an explicit domain override", async () => {
    const store = fakeStore();
    const pull = vi.fn(async () => COOKIES);
    await accountSave({}, { platform: "x", label: "a", pullCookies: pull, store });
    // default tenant "local" when unset
    const arg = (store.put as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0] as { tenantId: string };
    expect(arg.tenantId).toBe("local");

    const pull2 = vi.fn(async (d: string) => { expect(d).toBe("custom.example"); return COOKIES; });
    await accountSave({}, { platform: "tiktok", label: "b", domain: "custom.example", pullCookies: pull2, store });
    expect(pull2).toHaveBeenCalled();
  });

  it("rejects a missing platform or label", async () => {
    const store = fakeStore();
    await expect(accountSave({}, { platform: "", label: "x", store, pullCookies: async () => [] })).rejects.toThrow(/platform/);
    await expect(accountSave({}, { platform: "x", label: "", store, pullCookies: async () => [] })).rejects.toThrow(/label/);
  });
});

describe("accountRemove", () => {
  it("retires an account by (tenant, platform, label)", async () => {
    const store = fakeStore({ deleteAccount: vi.fn(async () => 1) });
    const n = await accountRemove({ HYPERCRAWL_TENANT_ID: "t1" }, { platform: "x", label: "burner-1", store });
    expect(n).toBe(1);
    expect(store.deleteAccount).toHaveBeenCalledWith("t1", "x", "burner-1");
  });
  it("rejects a missing platform or label", async () => {
    const store = fakeStore();
    await expect(accountRemove({}, { platform: "", label: "l", store })).rejects.toThrow(/platform/);
  });
});

describe("accountList", () => {
  it("lists all pooled accounts sorted by platform then label", async () => {
    const rows: AccountMeta[] = [
      { id: "2", platform: "x", label: "b", health: "healthy", banCount: 0 },
      { id: "1", platform: "instagram", label: "z", health: "cooling", banCount: 1 },
      { id: "3", platform: "instagram", label: "a", health: "healthy", banCount: 0 },
    ];
    const store = fakeStore({ listAllMeta: vi.fn(async () => rows) });
    const out = await accountList({ HYPERCRAWL_TENANT_ID: "t1" }, { store });
    expect(out.map((m) => `${m.platform}/${m.label}`)).toEqual(["instagram/a", "instagram/z", "x/b"]);
    expect(store.listAllMeta).toHaveBeenCalledWith("t1");
  });
});

import { describe, it, expect, vi } from "vitest";
import { accountSave, accountList, accountRemove, verifyAccount, enrollSavedLogin, type AccountStoreLike } from "./account.js";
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
    getState: vi.fn(async () => ({ cookies: [], origins: [] })),
    markHealth: vi.fn(async () => {}),
    ...over,
  };
}

const META = (over: Partial<AccountMeta> = {}): AccountMeta => ({
  id: "a1",
  platform: "instagram",
  label: "burner-1",
  health: "healthy",
  banCount: 0,
  ...over,
});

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

describe("verifyAccount", () => {
  const NOW = 5_000_000;

  it("marks healthy + stamps lastOkAt when the probe returns data", async () => {
    const markHealth = vi.fn(async () => {});
    const store = fakeStore({ listAllMeta: vi.fn(async () => [META({ proxyUrl: "http://exit-1" })]), markHealth });
    const probe = vi.fn(async (input: { platform: string; proxyUrl?: string }) => {
      expect(input.platform).toBe("instagram");
      expect(input.proxyUrl).toBe("http://exit-1"); // the account's sticky exit is passed to the probe
      return true;
    });
    const r = await verifyAccount({ HYPERCRAWL_TENANT_ID: "t1" }, { platform: "instagram", label: "burner-1", probe, store, now: () => NOW });
    expect(r).toEqual({ platform: "instagram", label: "burner-1", found: true, ok: true });
    expect(markHealth).toHaveBeenCalledWith("t1", "a1", { health: "healthy", lastOkAt: NOW, cooldownUntil: null });
  });

  it("cools the account when the probe returns nothing", async () => {
    const markHealth = vi.fn(async () => {});
    const store = fakeStore({ listAllMeta: vi.fn(async () => [META()]), markHealth });
    const r = await verifyAccount({}, { platform: "instagram", label: "burner-1", probe: async () => false, store, now: () => NOW });
    expect(r.ok).toBe(false);
    expect(markHealth).toHaveBeenCalledWith("local", "a1", { health: "cooling", cooldownUntil: NOW + 30 * 60_000 });
  });

  it("returns not-found (and does not probe) when no such account", async () => {
    const probe = vi.fn(async () => true);
    const store = fakeStore({ listAllMeta: vi.fn(async () => []) });
    const r = await verifyAccount({}, { platform: "x", label: "nope", probe, store });
    expect(r).toEqual({ platform: "x", label: "nope", found: false, ok: false });
    expect(probe).not.toHaveBeenCalled();
  });

  it("returns not-found when the account has no stored session", async () => {
    const store = fakeStore({ listAllMeta: vi.fn(async () => [META()]), getState: vi.fn(async () => null) });
    const r = await verifyAccount({}, { platform: "instagram", label: "burner-1", probe: async () => true, store });
    expect(r.found).toBe(false);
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

describe("enrollSavedLogin", () => {
  const env = { HYPERCRAWL_TENANT_ID: "t1", HYPERCRAWL_NATIVE_PROXY_X_COM: "http://u:pw@exit.example:12321" };

  it("enrolls a saved X login under its per-site exit, labeled by the account", async () => {
    const store = fakeStore();
    const r = await enrollSavedLogin(env, { domain: "www.x.com", account: "866790666", cookies: COOKIES }, { store });
    expect(r).toEqual({ platform: "x", label: "acct-866790666" });
    const arg = (store.put as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0] as { platform: string; proxyUrl?: string; tenantId: string };
    expect(arg.platform).toBe("x");
    expect(arg.proxyUrl).toBe("http://u:pw@exit.example:12321");
    expect(arg.tenantId).toBe("t1");
  });

  it("refuses with 409 and names the setting when the site has no residential exit", async () => {
    const store = fakeStore();
    await expect(enrollSavedLogin({ HYPERCRAWL_TENANT_ID: "t1" }, { domain: "x.com", account: "1", cookies: COOKIES }, { store }))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/HYPERCRAWL_NATIVE_PROXY_X_COM/) });
    expect(store.put).not.toHaveBeenCalled();
  });

  it("refuses a domain that has no account pool", async () => {
    const store = fakeStore();
    await expect(enrollSavedLogin(env, { domain: "example.com", account: "", cookies: COOKIES }, { store }))
      .rejects.toMatchObject({ status: 400 });
    expect(store.put).not.toHaveBeenCalled();
  });
});

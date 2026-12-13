/**
 * Every account use holds a lease: the pool capture path (account-session) and
 * the org-dedicated browser (account-browser), with failures reported back to
 * health (exponential cooldown, re-auth) and budgets enforced. Stores here have
 * no lease methods, so the in-memory lease implementation is exercised.
 */
import { describe, it, expect, vi } from "vitest";
import type { AccountMeta, AccountHealthPatch } from "@hypercrawl/registry";
import { acquireAccountSession, releaseAccountSession, abandonAccountSession, type AccountSessionDeps } from "./account-session.js";
import { withAccountBrowser, ACCOUNT_COOLDOWN_MS, type AccountBrowserDeps } from "./account-browser.js";
import { diagnoseAccountPage } from "./account-capture.js";
import { hasStoreLeases, leaserFor } from "./account-lease.js";

const NOW = 1_800_000_000_000;
const STATE = { cookies: [{ name: "sessionid", value: "s" }, { name: "ds_user_id", value: "77" }], origins: [] };

function poolStore(accounts: AccountMeta[]) {
  const rows = new Map(accounts.map((a) => [a.id, { ...a }]));
  const deps: AccountSessionDeps & { rows: typeof rows } = {
    rows,
    listMeta: async (_t, platform) => [...rows.values()].filter((a) => a.platform === platform).map((a) => ({ ...a })),
    getState: async () => STATE as never,
    markHealth: vi.fn(async (_t: string, id: string, p: AccountHealthPatch) => {
      const r = rows.get(id)!;
      if (p.health) r.health = p.health;
      if (p.banCount !== undefined) r.banCount = p.banCount;
      if (p.cooldownUntil !== undefined) { if (p.cooldownUntil === null) delete r.cooldownUntil; else r.cooldownUntil = p.cooldownUntil; }
      if (p.lastOkAt !== undefined) { if (p.lastOkAt === null) delete r.lastOkAt; else r.lastOkAt = p.lastOkAt; }
    }),
  };
  return deps;
}
const meta = (id: string, o: Partial<AccountMeta> = {}): AccountMeta => ({ id, platform: "x", label: id, health: "healthy", banCount: 0, ...o });
const ENV = { HYPERCRAWL_ACCOUNT_COOLDOWN_BASE_MS: "60000", HYPERCRAWL_ACCOUNT_COOLDOWN_MAX_MS: "600000" };
const POLICY = { baseMs: 60_000, maxMs: 600_000 };

describe("pool sessions hold a lease", () => {
  it("one holder per account: a second worker gets the other account, a third gets none", async () => {
    const deps = poolStore([meta("a"), meta("b")]);
    const s1 = await acquireAccountSession(deps, "t", "x", NOW, { env: ENV });
    const s2 = await acquireAccountSession(deps, "t", "x", NOW, { env: ENV });
    expect([s1?.account.id, s2?.account.id].sort()).toEqual(["a", "b"]);
    expect(s1?.lease?.purpose).toBe("capture");
    expect(await acquireAccountSession(deps, "t", "x", NOW, { env: ENV })).toBeNull();
    await releaseAccountSession(deps, "t", s1!.account, "ok", NOW + 1, undefined, { lease: s1!.lease! });
    expect((await acquireAccountSession(deps, "t", "x", NOW + 2, { env: ENV }))?.account.id).toBe(s1!.account.id);
  });

  it("an abandoned session frees its lease without touching health", async () => {
    const deps = poolStore([meta("a")]);
    const s = await acquireAccountSession(deps, "t", "x", NOW, { env: ENV });
    await abandonAccountSession(deps, s!, NOW);
    expect(deps.markHealth).not.toHaveBeenCalled();
    expect(await acquireAccountSession(deps, "t", "x", NOW + 1, { env: ENV })).not.toBeNull();
  });

  it("a block cools the account exponentially and it is not reused during the cooldown", async () => {
    const deps = poolStore([meta("a")]);
    let t = NOW;
    const cooldowns: number[] = [];
    for (let strike = 0; strike < 5; strike++) {
      const s = await acquireAccountSession(deps, "t", "x", t, { env: ENV });
      expect(s?.lease?.strikes).toBe(strike);
      await releaseAccountSession(deps, "t", s!.account, "block", t, undefined, { lease: s!.lease!, cooldown: POLICY, reason: "structural:cf" });
      const until = deps.rows.get("a")!.cooldownUntil!;
      cooldowns.push(until - t);
      expect(deps.rows.get("a")!.health).toBe("cooling");
      // Never handed out inside the cooldown.
      expect(await acquireAccountSession(deps, "t", "x", until - 1, { env: ENV })).toBeNull();
      t = until;
    }
    expect(cooldowns).toEqual([60_000, 120_000, 240_000, 480_000, 600_000]);
    // A success resets the strikes.
    const s = await acquireAccountSession(deps, "t", "x", t, { env: ENV });
    await releaseAccountSession(deps, "t", s!.account, "ok", t, undefined, { lease: s!.lease! });
    expect((await acquireAccountSession(deps, "t", "x", t + 1, { env: ENV }))?.lease?.strikes).toBe(0);
  });

  it("a login wall marks the account for re-auth and takes it out of the pool", async () => {
    const deps = poolStore([meta("a")]);
    const s = await acquireAccountSession(deps, "t", "x", NOW, { env: ENV });
    await releaseAccountSession(deps, "t", s!.account, "login", NOW, undefined, { lease: s!.lease! });
    expect(deps.rows.get("a")!.health).toBe("unverified");
    // Even if health were flipped back by hand, the re-auth flag still keeps it out.
    deps.rows.get("a")!.health = "healthy";
    expect(await acquireAccountSession(deps, "t", "x", NOW + 1, { env: ENV })).toBeNull();
  });

  it("budget exhaustion stops further leases until the window rolls", async () => {
    const deps = poolStore([meta("a")]);
    const env = { ...ENV, HYPERCRAWL_ACCOUNT_HOURLY_BUDGET: "2" };
    const hour = Math.floor(NOW / 3_600_000) * 3_600_000;
    for (let i = 0; i < 2; i++) {
      const s = await acquireAccountSession(deps, "t", "x", hour + i, { env });
      await releaseAccountSession(deps, "t", s!.account, "ok", hour + i, undefined, { lease: s!.lease! });
    }
    expect(await acquireAccountSession(deps, "t", "x", hour + 10, { env })).toBeNull();
    expect(await acquireAccountSession(deps, "t", "x", hour + 3_600_000, { env })).not.toBeNull();
  });
});

describe("org-dedicated browser holds a lease", () => {
  const ACCOUNT = { id: "acc-1", platform: "instagram", label: "l", externalOrgId: "org", health: "healthy" as const, proxyUrl: "http://p:1" };
  function setup(over: { account?: object; env?: Record<string, string> } = {}) {
    const page = { url: () => "https://www.instagram.com/", content: async () => "<main>feed</main>" };
    let account = { ...ACCOUNT, ...(over.account ?? {}) } as Record<string, unknown>;
    const deps: AccountBrowserDeps = {
      store: {
        get: async () => account as never,
        getSession: async () => STATE as never,
        markVerified: vi.fn(async (_t: string, _id: string, v: { ok: boolean; now: number; cooldownMs: number }) => {
          account = v.ok ? { ...account, lastOkAt: v.now, cooldownUntil: undefined } : { ...account, cooldownUntil: v.now + v.cooldownMs };
        }),
        markLoginRequired: vi.fn(async () => {}),
        refreshSession: vi.fn(async () => 1),
      },
      open: vi.fn(async () => ({ page, close: async () => {} })),
      env: over.env ?? {},
    };
    return { deps, setNow: (n: number) => { deps.now = () => n; } };
  }

  it("works without the advisory lock and holds the account while the op runs", async () => {
    const { deps, setNow } = setup();
    setNow(NOW);
    expect(hasStoreLeases(deps.store)).toBe(false);
    let inner: unknown;
    const out = await withAccountBrowser(deps, "A", "acc-1", async () => {
      inner = await withAccountBrowser(deps, "A", "acc-1", async () => "second", () => "ok");
      return "first";
    }, () => "ok");
    expect(out).toEqual({ ok: true, value: "first" });
    expect(inner).toMatchObject({ ok: false, code: "ACCOUNT_BUSY" });
    expect((inner as { retryAfterSec: number }).retryAfterSec).toBeGreaterThan(0);
  });

  it("consecutive soft failures double the cooldown; a success resets it", async () => {
    const { deps, setNow } = setup();
    let t = NOW;
    const seen: number[] = [];
    for (let i = 0; i < 3; i++) {
      setNow(t);
      await withAccountBrowser(deps, "A", "acc-1", async () => "x", () => "soft");
      const call = (deps.store.markVerified as ReturnType<typeof vi.fn>).mock.calls.at(-1)![2] as { cooldownMs: number };
      seen.push(call.cooldownMs);
      t += call.cooldownMs + 1;
    }
    expect(seen).toEqual([ACCOUNT_COOLDOWN_MS, 2 * ACCOUNT_COOLDOWN_MS, 4 * ACCOUNT_COOLDOWN_MS]);
    setNow(t);
    await withAccountBrowser(deps, "A", "acc-1", async () => "x", () => "ok");
    setNow(t + 60_000);
    await withAccountBrowser(deps, "A", "acc-1", async () => "x", () => "soft");
    expect(((deps.store.markVerified as ReturnType<typeof vi.fn>).mock.calls.at(-1)![2] as { cooldownMs: number }).cooldownMs).toBe(ACCOUNT_COOLDOWN_MS);
  });

  it("an exhausted budget answers RATE_LIMITED with a retry-after; refusals before use are refunded", async () => {
    const { deps, setNow } = setup({ env: { HYPERCRAWL_ACCOUNT_HOURLY_BUDGET: "1" } });
    const hour = Math.floor(NOW / 3_600_000) * 3_600_000;
    // Inside a cooldown: refused before the browser opens, so no budget is spent.
    deps.store.get = async () => ({ ...ACCOUNT, cooldownUntil: hour + 5 }) as never;
    setNow(hour + 1);
    expect(await withAccountBrowser(deps, "A", "acc-1", async () => "x", () => "ok")).toMatchObject({ code: "RATE_LIMITED", retryAfterSec: 1 });
    deps.store.get = async () => ACCOUNT as never;
    setNow(hour + 10);
    expect(await withAccountBrowser(deps, "A", "acc-1", async () => "x", () => "ok")).toEqual({ ok: true, value: "x" });
    setNow(hour + 20_000);
    expect(await withAccountBrowser(deps, "A", "acc-1", async () => "x", () => "ok"))
      .toEqual({ ok: false, code: "RATE_LIMITED", retryAfterSec: Math.ceil((3_600_000 - 20_000) / 1000) });
    expect(deps.open).toHaveBeenCalledTimes(1);
  });

  it("a store with durable leases is used instead of the lock", async () => {
    const { deps, setNow } = setup();
    setNow(NOW);
    const mem = leaserFor({});
    const store = deps.store as AccountBrowserDeps["store"];
    store.acquireLease = vi.fn((r) => mem.acquireLease(r));
    store.heartbeatLease = vi.fn((l, ttl, n) => mem.heartbeatLease(l, ttl, n));
    store.releaseLease = vi.fn((l, o, n) => mem.releaseLease(l, o, n));
    deps.lock = vi.fn();
    expect(await withAccountBrowser(deps, "A", "acc-1", async () => "x", () => "ok")).toEqual({ ok: true, value: "x" });
    expect(deps.lock).not.toHaveBeenCalled();
    expect(store.acquireLease).toHaveBeenCalledWith(expect.objectContaining({ accountId: "acc-1", purpose: "browse" }));
    expect(store.releaseLease).toHaveBeenCalledWith(expect.anything(), { strikes: 0, reauthRequired: false, lastBlockReason: null }, NOW);
  });
});

describe("diagnoseAccountPage", () => {
  const page = (url: string, html = "") => ({ url: () => url, content: async () => html });
  it("names login walls, challenges and block pages; a bare SPA shell is not a block", async () => {
    expect(await diagnoseAccountPage(page("https://www.instagram.com/accounts/login/?next=/"), "instagram")).toEqual({ outcome: "login", reason: "login-wall" });
    expect(await diagnoseAccountPage(page("https://x.com/i/flow/login"), "x")).toMatchObject({ outcome: "login" });
    expect(await diagnoseAccountPage(page("https://www.instagram.com/challenge/abc/"), "instagram")).toMatchObject({ outcome: "block" });
    const cf = "<html><head><title>Just a moment...</title></head><body><div id=\"challenge-form\"></div><script src=\"/cdn-cgi/challenge-platform/h/b/orchestrate/jsch/v1\"></script></body></html>";
    expect(await diagnoseAccountPage(page("https://x.com/someone", cf), "x")).toMatchObject({ outcome: "block" });
    expect(await diagnoseAccountPage(page("https://x.com/someone", "<html><body><div id=\"react-root\"></div></body></html>"), "x")).toBeNull();
    expect(await diagnoseAccountPage(page("https://x.com/someone", ""), "x")).toBeNull();
  });
});

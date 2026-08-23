import { describe, it, expect, vi } from "vitest";
import {
  acquireAccountSession,
  releaseAccountSession,
  type AccountSessionDeps,
} from "./account-session.js";
import { DEFAULT_COOLDOWN_MS } from "@hypercrawl/platforms";
import type { AccountMeta } from "@hypercrawl/registry";

const NOW = 1_000_000;

function meta(over: Partial<AccountMeta> = {}): AccountMeta {
  return {
    id: "a1",
    platform: "instagram",
    label: "acct-1",
    health: "healthy",
    banCount: 0,
    ...over,
  };
}

function fakeDeps(over: Partial<AccountSessionDeps> = {}): AccountSessionDeps {
  return {
    listMeta: vi.fn(async () => [meta()]),
    getState: vi.fn(async () => ({ cookies: [], origins: [] })),
    markHealth: vi.fn(async () => {}),
    ...over,
  };
}

describe("acquireAccountSession", () => {
  it("selects an eligible account and loads its session + sticky proxy", async () => {
    const deps = fakeDeps({
      listMeta: vi.fn(async () => [meta({ proxyUrl: "http://exit-1" })]),
    });
    const s = await acquireAccountSession(deps, "t1", "instagram", NOW);
    expect(s).not.toBeNull();
    expect(s!.account.id).toBe("a1");
    expect(s!.proxyUrl).toBe("http://exit-1");
    expect(s!.storageState).toEqual({ cookies: [], origins: [] });
    expect(deps.getState).toHaveBeenCalledWith("t1", "a1");
  });

  it("returns null when no account is eligible (all banned) and does not decrypt", async () => {
    const getState = vi.fn(async () => ({ cookies: [], origins: [] }));
    const deps = fakeDeps({
      listMeta: vi.fn(async () => [meta({ health: "banned" })]),
      getState,
    });
    expect(await acquireAccountSession(deps, "t1", "instagram", NOW)).toBeNull();
    expect(getState).not.toHaveBeenCalled();
  });

  it("returns null when the selected account has no stored session", async () => {
    const deps = fakeDeps({ getState: vi.fn(async () => null) });
    expect(await acquireAccountSession(deps, "t1", "instagram", NOW)).toBeNull();
  });

  it("picks the least-recently-used eligible account", async () => {
    const deps = fakeDeps({
      listMeta: vi.fn(async () => [
        meta({ id: "recent", lastOkAt: NOW - 1_000 }),
        meta({ id: "older", lastOkAt: NOW - 100_000 }),
      ]),
    });
    const s = await acquireAccountSession(deps, "t1", "instagram", NOW);
    expect(s!.account.id).toBe("older");
  });
});

describe("releaseAccountSession", () => {
  it("ok -> healthy, stamps lastOkAt, clears cooldown", async () => {
    const markHealth = vi.fn(async () => {});
    await releaseAccountSession(fakeDeps({ markHealth }), "t1", meta(), "ok", NOW);
    expect(markHealth).toHaveBeenCalledWith("t1", "a1", {
      health: "healthy",
      banCount: 0,
      lastOkAt: NOW,
      cooldownUntil: null,
    });
  });

  it("soft -> cooling with a cooldown deadline", async () => {
    const markHealth = vi.fn(async () => {});
    await releaseAccountSession(fakeDeps({ markHealth }), "t1", meta(), "soft", NOW);
    expect(markHealth).toHaveBeenCalledWith("t1", "a1", {
      health: "cooling",
      banCount: 0,
      lastOkAt: null,
      cooldownUntil: NOW + DEFAULT_COOLDOWN_MS,
    });
  });

  it("two-strike: a soft failure while the account is ALREADY cooling escalates to banned", async () => {
    const markHealth = vi.fn(async () => {});
    // account was selected after its first cooldown elapsed (health still "cooling")
    // and failed again -> must ban, not cool forever.
    await releaseAccountSession(fakeDeps({ markHealth }), "t1", meta({ health: "cooling", banCount: 0 }), "soft", NOW);
    const patch = (markHealth as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![2] as {
      health: string;
      banCount: number;
    };
    expect(patch.health).toBe("banned");
    expect(patch.banCount).toBe(1);
  });

  it("a soft failure on a HEALTHY account only cools it (first strike)", async () => {
    const markHealth = vi.fn(async () => {});
    await releaseAccountSession(fakeDeps({ markHealth }), "t1", meta({ health: "healthy" }), "soft", NOW);
    const patch = (markHealth as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![2] as { health: string };
    expect(patch.health).toBe("cooling");
  });

  it("hard -> banned, increments banCount", async () => {
    const markHealth = vi.fn(async () => {});
    await releaseAccountSession(fakeDeps({ markHealth }), "t1", meta({ banCount: 2 }), "hard", NOW);
    const patch = (markHealth as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![2] as {
      health: string;
      banCount: number;
    };
    expect(patch.health).toBe("banned");
    expect(patch.banCount).toBe(3);
  });
});

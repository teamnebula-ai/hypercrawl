import { describe, it, expect } from "vitest";
import {
  isEligible,
  selectAccount,
  markOk,
  markCooling,
  markBanned,
  DEFAULT_COOLDOWN_MS,
  type PoolAccount,
} from "./pool.js";

const T = 1_000_000; // fixed "now"

function acc(over: Partial<PoolAccount> & Pick<PoolAccount, "id">): PoolAccount {
  return {
    platform: "linkedin",
    label: over.id,
    health: "healthy",
    banCount: 0,
    ...over,
  };
}

describe("isEligible", () => {
  it("healthy is eligible", () => {
    expect(isEligible(acc({ id: "a", health: "healthy" }), T)).toBe(true);
  });
  it("cooling is eligible only after the cooldown elapses", () => {
    expect(isEligible(acc({ id: "a", health: "cooling", cooldownUntil: T + 1 }), T)).toBe(false);
    expect(isEligible(acc({ id: "a", health: "cooling", cooldownUntil: T }), T)).toBe(true);
    expect(isEligible(acc({ id: "a", health: "cooling", cooldownUntil: T - 1 }), T)).toBe(true);
  });
  it("banned and unverified are never eligible", () => {
    expect(isEligible(acc({ id: "a", health: "banned" }), T)).toBe(false);
    expect(isEligible(acc({ id: "a", health: "unverified" }), T)).toBe(false);
  });
});

describe("selectAccount", () => {
  it("returns null when no eligible account exists for the platform", () => {
    const accounts = [acc({ id: "x", platform: "tiktok" }), acc({ id: "y", health: "banned" })];
    expect(selectAccount(accounts, "linkedin", T)).toBeNull();
  });

  it("filters by platform", () => {
    const accounts = [acc({ id: "li", platform: "linkedin" }), acc({ id: "tt", platform: "tiktok" })];
    expect(selectAccount(accounts, "tiktok", T)?.id).toBe("tt");
  });

  it("prefers a never-used account over a recently-used one (LRU spreads load)", () => {
    const used = acc({ id: "used", lastOkAt: T - 5 });
    const fresh = acc({ id: "fresh" }); // no lastOkAt
    expect(selectAccount([used, fresh], "linkedin", T)?.id).toBe("fresh");
  });

  it("among used accounts picks the least-recently-used", () => {
    const old = acc({ id: "old", lastOkAt: T - 100 });
    const recent = acc({ id: "recent", lastOkAt: T - 1 });
    expect(selectAccount([recent, old], "linkedin", T)?.id).toBe("old");
  });

  it("breaks ties deterministically by id", () => {
    const b = acc({ id: "b", lastOkAt: T - 10 });
    const a = acc({ id: "a", lastOkAt: T - 10 });
    expect(selectAccount([b, a], "linkedin", T)?.id).toBe("a");
  });

  it("treats an expired cooling account as selectable again", () => {
    const cooled = acc({ id: "cooled", health: "cooling", cooldownUntil: T - 1, lastOkAt: T - 999 });
    expect(selectAccount([cooled], "linkedin", T)?.id).toBe("cooled");
  });
});

describe("transitions", () => {
  it("markOk → healthy, stamps lastOkAt, clears cooldown", () => {
    const before = acc({ id: "a", health: "cooling", cooldownUntil: T + 100, lastOkAt: T - 50 });
    const after = markOk(before, T);
    expect(after.health).toBe("healthy");
    expect(after.lastOkAt).toBe(T);
    expect(after.cooldownUntil).toBeUndefined();
  });

  it("markCooling → cooling with cooldownUntil = now + window", () => {
    const after = markCooling(acc({ id: "a" }), T);
    expect(after.health).toBe("cooling");
    expect(after.cooldownUntil).toBe(T + DEFAULT_COOLDOWN_MS);
  });

  it("markCooling honors a custom window", () => {
    expect(markCooling(acc({ id: "a" }), T, 5_000).cooldownUntil).toBe(T + 5_000);
  });

  it("markBanned → banned and increments banCount", () => {
    const after = markBanned(acc({ id: "a", banCount: 2 }));
    expect(after.health).toBe("banned");
    expect(after.banCount).toBe(3);
  });
});

describe("ban → retry on the next healthy account (spec exit gate)", () => {
  it("after banning the selected account, selection returns a different healthy one", () => {
    let accounts: PoolAccount[] = [acc({ id: "a", lastOkAt: T - 100 }), acc({ id: "b", lastOkAt: T - 50 })];
    const first = selectAccount(accounts, "linkedin", T);
    expect(first?.id).toBe("a"); // LRU
    // Simulate a ban on 'a', persist the transition, re-select.
    accounts = accounts.map((x) => (x.id === first!.id ? markBanned(x) : x));
    const second = selectAccount(accounts, "linkedin", T);
    expect(second?.id).toBe("b");
  });

  it("when the pool is exhausted (all banned) selection is null → caller degrades to unblocker", () => {
    const accounts = [acc({ id: "a", health: "banned" }), acc({ id: "b", health: "banned" })];
    expect(selectAccount(accounts, "linkedin", T)).toBeNull();
  });
});

/**
 * Per-account daily action caps and quiet hours, evaluated in the owner's timezone.
 */

import { describe, it, expect } from "vitest";
import {
  checkActionWindow,
  createMemoryLedger,
  limitsFromEnv,
  parseQuietHours,
  zonedTimeToUtc,
  PacingRefusedError,
  type PacingLimits,
} from "./pacing-limits.js";

const NY: PacingLimits = {
  dailyCap: 3,
  quietHours: { startMin: 23 * 60, endMin: 7 * 60 },
  timeZone: "America/New_York",
};

describe("parseQuietHours", () => {
  it("parses HH:MM-HH:MM and off", () => {
    expect(parseQuietHours("23:00-07:00")).toEqual({ startMin: 1380, endMin: 420 });
    expect(parseQuietHours("01:30-05:15")).toEqual({ startMin: 90, endMin: 315 });
    expect(parseQuietHours("off")).toBeNull();
    expect(parseQuietHours("0")).toBeNull();
    expect(() => parseQuietHours("25:00-07:00")).toThrow();
    expect(() => parseQuietHours("nonsense")).toThrow();
  });
});

describe("zonedTimeToUtc", () => {
  it("converts a local wall time to the UTC instant", () => {
    expect(zonedTimeToUtc(2026, 12, 14, 7 * 60, "America/New_York").toISOString()).toBe(
      "2026-12-14T12:00:00.000Z",
    );
    // Summer (EDT, UTC-4).
    expect(zonedTimeToUtc(2026, 7, 1, 0, "America/New_York").toISOString()).toBe(
      "2026-07-01T04:00:00.000Z",
    );
    expect(zonedTimeToUtc(2026, 12, 14, 0, "UTC").toISOString()).toBe("2026-12-14T00:00:00.000Z");
  });
});

describe("checkActionWindow", () => {
  it("refuses inside quiet hours with the local end of the quiet window as next allowed time", () => {
    const ledger = createMemoryLedger();
    // 2026-12-14T04:30Z = 23:30 on Dec 13 in New York (EST).
    const r = checkActionWindow({
      account: "acct",
      kind: "click",
      now: new Date("2026-12-14T04:30:00Z"),
      limits: NY,
      ledger,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.refusal.code).toBe("pacing_refused");
    expect(r.refusal.reason).toBe("quiet_hours");
    expect(r.refusal.account).toBe("acct");
    expect(r.refusal.nextAllowedAt).toBe("2026-12-14T12:00:00.000Z");
    // Early morning (05:00 local) -> same-day 07:00.
    const r2 = checkActionWindow({
      account: "acct",
      kind: "scroll",
      now: new Date("2026-12-14T10:00:00Z"),
      limits: NY,
      ledger,
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.refusal.nextAllowedAt).toBe("2026-12-14T12:00:00.000Z");
  });

  it("allows up to the daily cap, then refuses until the next allowed local morning", () => {
    const ledger = createMemoryLedger();
    const now = new Date("2026-12-14T15:00:00Z"); // 10:00 local
    for (let i = 0; i < 3; i++) {
      const ok = checkActionWindow({ account: "acct", kind: "click", now, limits: NY, ledger });
      expect(ok.ok).toBe(true);
    }
    const r = checkActionWindow({ account: "acct", kind: "type", now, limits: NY, ledger });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.refusal.reason).toBe("daily_cap");
    // Local midnight falls in quiet hours, so the next allowed time is 07:00 local on Dec 15.
    expect(r.refusal.nextAllowedAt).toBe("2026-12-15T12:00:00.000Z");
    expect(r.refusal.message).toMatch(/3/);
    // Another account is unaffected.
    expect(checkActionWindow({ account: "other", kind: "click", now, limits: NY, ledger }).ok).toBe(true);
    // A refused action is not recorded.
    expect(ledger.count("acct", "2026-12-14")).toBe(3);
  });

  it("scroll does not count toward the cap", () => {
    const ledger = createMemoryLedger();
    const now = new Date("2026-12-14T15:00:00Z");
    for (let i = 0; i < 10; i++) {
      expect(checkActionWindow({ account: "a", kind: "scroll", now, limits: NY, ledger }).ok).toBe(true);
    }
    expect(ledger.count("a", "2026-12-14")).toBe(0);
  });

  it("resets on the owner's local day, not UTC", () => {
    const ledger = createMemoryLedger();
    const limits: PacingLimits = { ...NY, quietHours: null, dailyCap: 1 };
    // 23:30 local Dec 13 (04:30Z Dec 14) and 00:30 local Dec 14 (05:30Z) are different local days.
    expect(checkActionWindow({ account: "a", kind: "click", now: new Date("2026-12-14T04:30:00Z"), limits, ledger }).ok).toBe(true);
    expect(checkActionWindow({ account: "a", kind: "click", now: new Date("2026-12-14T05:30:00Z"), limits, ledger }).ok).toBe(true);
    const r = checkActionWindow({ account: "a", kind: "click", now: new Date("2026-12-14T06:00:00Z"), limits, ledger });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusal.nextAllowedAt).toBe("2026-12-15T05:00:00.000Z");
  });

  it("cap 0 and quiet hours off disable both checks", () => {
    const ledger = createMemoryLedger();
    const limits: PacingLimits = { dailyCap: 0, quietHours: null, timeZone: "UTC" };
    for (let i = 0; i < 1000; i++) {
      expect(checkActionWindow({ account: "a", kind: "click", now: new Date("2026-12-14T03:00:00Z"), limits, ledger }).ok).toBe(true);
    }
  });

  it("PacingRefusedError carries the typed refusal", () => {
    const ledger = createMemoryLedger();
    const r = checkActionWindow({ account: "acct", kind: "click", now: new Date("2026-12-14T04:30:00Z"), limits: NY, ledger });
    if (r.ok) throw new Error("expected refusal");
    const err = new PacingRefusedError(r.refusal);
    expect(err).toBeInstanceOf(Error);
    expect(err.refusal.reason).toBe("quiet_hours");
    expect(err.message).toContain("2026-12-14T12:00:00.000Z");
  });
});

describe("limitsFromEnv", () => {
  it("is on by default with conservative values", () => {
    const l = limitsFromEnv({});
    expect(l.dailyCap).toBeGreaterThan(0);
    expect(l.dailyCap).toBeLessThanOrEqual(300);
    expect(l.quietHours).not.toBeNull();
    expect(typeof l.timeZone).toBe("string");
  });

  it("reads the settings", () => {
    const l = limitsFromEnv({
      HYPERCRAWL_ACTION_DAILY_CAP: "50",
      HYPERCRAWL_QUIET_HOURS: "off",
      HYPERCRAWL_OWNER_TIMEZONE: "Europe/Berlin",
    });
    expect(l).toEqual({ dailyCap: 50, quietHours: null, timeZone: "Europe/Berlin" });
  });
});

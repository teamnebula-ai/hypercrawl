/**
 * Cron next-run computation — pure, no database. The hard case is timezone +
 * DST: a schedule's wall-clock time must hold across a spring-forward boundary
 * while its UTC offset shifts. This is where cron schedulers reliably break, so
 * it is the primary regression net.
 */

import { describe, it, expect } from "vitest";
import { nextRun, isValidCron } from "./cron.js";

describe("nextRun", () => {
  it("computes the next occurrence in UTC", () => {
    const next = nextRun("0 12 * * *", "UTC", new Date("2026-03-07T10:00:00Z"));
    expect(next.toISOString()).toBe("2026-03-07T12:00:00.000Z");
  });

  it("returns a time strictly after `after`", () => {
    // `after` is exactly noon UTC; the next daily-noon must be the FOLLOWING day.
    const next = nextRun("0 12 * * *", "UTC", new Date("2026-03-07T12:00:00Z"));
    expect(next.toISOString()).toBe("2026-03-08T12:00:00.000Z");
  });

  it("holds wall-clock time across a spring-forward DST boundary", () => {
    // America/New_York springs forward 2026-03-08 02:00 EST -> 03:00 EDT.
    // Noon stays noon, but its UTC offset moves from -5 (EST) to -4 (EDT).
    const first = nextRun("0 12 * * *", "America/New_York", new Date("2026-03-07T10:00:00Z"));
    expect(first.toISOString()).toBe("2026-03-07T17:00:00.000Z"); // noon EST
    const second = nextRun("0 12 * * *", "America/New_York", first);
    expect(second.toISOString()).toBe("2026-03-08T16:00:00.000Z"); // noon EDT
  });

  it("throws a clear error on an invalid cron expression", () => {
    expect(() => nextRun("not a cron", "UTC", new Date())).toThrow(/cron/i);
  });
});

describe("isValidCron", () => {
  it("accepts a valid expression", () => {
    expect(isValidCron("*/15 * * * *")).toBe(true);
  });

  it("rejects an invalid expression", () => {
    expect(isValidCron("99 99 * * *")).toBe(false);
  });
});

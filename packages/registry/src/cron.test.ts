/**
 * Check cron boundaries and timezone offsets against fixed timestamps.
 * These tests do not contact a database or network.
 */

import { describe, it, expect } from "vitest";
import { nextRun, isValidCron } from "./cron.js";

describe("nextRun", () => {
  it("computes the next occurrence in UTC", () => {
    const next = nextRun("0 12 * * *", "UTC", new Date("2026-03-07T10:00:00Z"));
    expect(next.toISOString()).toBe("2026-03-07T12:00:00.000Z");
  });

  it("returns a time strictly after `after`", () => {
    // A daily noon schedule must advance to tomorrow when after is noon.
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

  it("holds wall-clock time across a fall-back DST boundary", () => {
    const first = nextRun("0 12 * * *", "America/New_York", new Date("2026-10-31T10:00:00Z"));
    expect(first.toISOString()).toBe("2026-10-31T16:00:00.000Z");
    expect(nextRun("0 12 * * *", "America/New_York", first).toISOString())
      .toBe("2026-11-01T17:00:00.000Z");
  });

  it.each([
    ["2026-03-07T11:59:59.999Z", "2026-03-07T12:00:00.000Z"],
    ["2026-03-07T12:00:00.001Z", "2026-03-08T12:00:00.000Z"],
  ])("handles fractional-second boundary %s", (after, expected) => {
    expect(nextRun("0 12 * * *", "UTC", new Date(after)).toISOString()).toBe(expected);
  });

  it("advances a stepped schedule across the UTC year boundary", () => {
    expect(nextRun("*/15 * * * *", "UTC", new Date("2026-12-31T23:59:59.999Z")).toISOString())
      .toBe("2027-01-01T00:00:00.000Z");
  });

  it("supports six-field expressions and advances beyond an exact occurrence", () => {
    expect(nextRun("*/10 * * * * *", "UTC", new Date("2026-03-07T12:00:10Z")).toISOString())
      .toBe("2026-03-07T12:00:20.000Z");
  });

  it("preserves the input date and supports named expressions", () => {
    const after = new Date("2026-03-07T12:00:00Z");
    expect(nextRun("@daily", "UTC", after).toISOString()).toBe("2026-03-08T00:00:00.000Z");
    expect(after.toISOString()).toBe("2026-03-07T12:00:00.000Z");
  });

  it.each(["UTC", "America/New_York"])("repeats the same hashed occurrence in %s", (timezone) => {
    const after = new Date("2026-03-07T00:00:00Z");
    const occurrences = Array.from({ length: 8 }, () => nextRun("H H * * *", timezone, after).getTime());
    expect(new Set(occurrences).size).toBe(1);
  });

  it("keeps the hashed daily time when the boundary date changes", () => {
    const first = nextRun("H H * * *", "UTC", new Date("2026-03-07T00:00:00Z"));
    let previous = first;
    for (let day = 1; day <= 8; day++) {
      const next = nextRun("H H * * *", "UTC", previous);
      expect(next.getTime() - previous.getTime()).toBe(24 * 60 * 60 * 1000);
      expect(next.getUTCHours()).toBe(first.getUTCHours());
      expect(next.getUTCMinutes()).toBe(first.getUTCMinutes());
      previous = next;
    }
  });

  it.each(["", "   "])("rejects empty expression %j instead of selecting a default schedule", (cron) => {
    expect(() => nextRun(cron, "UTC", new Date("2026-03-07T10:00:00Z"))).toThrow(/cron/i);
  });

  it.each(["", "   ", "Not/A_Timezone"])("rejects invalid timezone %j with its own diagnostic", (timezone) => {
    expect(() => nextRun("0 12 * * *", timezone, new Date("2026-03-07T10:00:00Z")))
      .toThrow(/timezone/i);
  });

  it("rejects an invalid boundary date with its own diagnostic", () => {
    expect(() => nextRun("0 12 * * *", "UTC", new Date(NaN))).toThrow(/after.*valid date/i);
  });

  it("throws a clear error on an invalid cron expression", () => {
    expect(() => nextRun("not a cron", "UTC", new Date("2026-03-07T10:00:00Z"))).toThrow(/cron/i);
  });
});

describe("isValidCron", () => {
  it("accepts a valid expression", () => {
    expect(isValidCron("*/15 * * * *")).toBe(true);
  });

  it.each(["", "   ", "*/0 * * * *", "0 0 31 2 *", "not a cron"])("rejects invalid expression %j", (cron) => {
    expect(isValidCron(cron)).toBe(false);
  });

  it.each(["@daily", "*/10 * * * * *", "0 0 29 2 *", "H H * * *"])("accepts supported expression %j", (cron) => {
    expect(isValidCron(cron)).toBe(true);
  });

  it.each(["0 0 H(29-31) 2 *", "0 0 H(28-31) 2 *", "0 0 H 2 *"])(
    "keeps calendar-hash validation and calculation consistent for %j",
    (cron) => {
      const valid = isValidCron(cron);
      const validations = Array.from({ length: 100 }, () => isValidCron(cron));
      expect(validations).toEqual(Array(100).fill(valid));
      for (const timezone of ["UTC", "America/New_York"]) {
        for (const after of ["2026-01-01T00:00:00Z", "2027-02-01T00:00:00Z"]) {
          const calculate = () => nextRun(cron, timezone, new Date(after));
          if (valid) expect(calculate).not.toThrow();
          else expect(calculate).toThrow(/cron/i);
        }
      }
    },
  );

  it("rejects an invalid expression", () => {
    expect(isValidCron("99 99 * * *")).toBe(false);
  });
});

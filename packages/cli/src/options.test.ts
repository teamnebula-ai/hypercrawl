import { describe, expect, it } from "vitest";
import { numericOption } from "./options.js";

describe("numericOption", () => {
  it("returns undefined when the flag is omitted", () => {
    expect(numericOption("--max-usd", undefined)).toBeUndefined();
  });

  it("treats an empty value as omitted (matches the prior truthiness guard)", () => {
    // The old code was `values[x] ? Number(...) : undefined`, so "" -> undefined.
    expect(numericOption("--max-pages", "")).toBeUndefined();
  });

  it("parses a valid integer", () => {
    expect(numericOption("--max-pages", "10")).toBe(10);
  });

  it("parses a valid float", () => {
    expect(numericOption("--max-usd", "0.5")).toBe(0.5);
  });

  it("parses zero and negative finite values (finiteness is the only gate)", () => {
    expect(numericOption("--page-wait", "0")).toBe(0);
    expect(numericOption("--max-usd", "-1")).toBe(-1);
  });

  // The bug this guards: `Number("abc")` is NaN, and the old inline
  // `Number(values[x])` leaked that NaN downstream where `usdSpent >= NaN` /
  // `steps >= NaN` are ALWAYS false (the cap is silently disabled) and
  // `Math.max(1, NaN)` = NaN makes pagination capture zero pages. A non-finite
  // value must now fail LOUDLY instead.
  it("throws a clear error on a non-numeric value (NaN would silently disable a cap)", () => {
    expect(() => numericOption("--max-usd", "1O")).toThrow(/--max-usd must be a number \(got "1O"\)/);
  });

  it("throws on Infinity (not a usable finite cap)", () => {
    expect(() => numericOption("--max-steps", "Infinity")).toThrow(/--max-steps must be a number/);
  });

  it("throws on a trailing-unit typo like '5m'", () => {
    expect(() => numericOption("--page-wait", "5m")).toThrow(/--page-wait must be a number/);
  });
});

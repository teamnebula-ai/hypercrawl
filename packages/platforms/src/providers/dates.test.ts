import { describe, it, expect } from "vitest";
import { isoFromEpochSec } from "./dates.js";
import { mapItemList } from "./tiktok.js";

describe("isoFromEpochSec", () => {
  it("converts a valid epoch-seconds value to ISO", () => {
    expect(isoFromEpochSec(1_700_000_000)).toBe(new Date(1_700_000_000 * 1000).toISOString());
  });
  it("returns undefined for non-numbers and out-of-range values (never throws)", () => {
    expect(isoFromEpochSec(undefined)).toBeUndefined();
    expect(isoFromEpochSec("2023")).toBeUndefined();
    expect(isoFromEpochSec(NaN)).toBeUndefined();
    expect(isoFromEpochSec(Infinity)).toBeUndefined();
    // n*1000 > 8.64e15 -> Invalid Date; must NOT throw.
    expect(() => isoFromEpochSec(9e12)).not.toThrow();
    expect(isoFromEpochSec(9e12)).toBeUndefined();
  });
});

describe("mapper never throws on a corrupt timestamp (contract)", () => {
  it("tiktok mapItemList drops createdAt instead of throwing the whole batch", () => {
    const bad = { itemList: [{ id: "1", desc: "x", createTime: 9e12 }, { id: "2", desc: "y", createTime: 1_700_000_000 }] };
    let recs: ReturnType<typeof mapItemList>;
    expect(() => (recs = mapItemList(bad))).not.toThrow();
    expect(recs!).toHaveLength(2); // the good item is NOT lost to the bad one throwing
    expect(recs![0]!.createdAt).toBeUndefined();
    expect(recs![1]!.createdAt).toBe(new Date(1_700_000_000 * 1000).toISOString());
  });
});

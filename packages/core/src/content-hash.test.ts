import { describe, it, expect } from "vitest";
import { contentHash, classifyChange, removedUrls, dataHash } from "./content-hash.js";

describe("contentHash", () => {
  it("is stable for the same input and differs when content changes", () => {
    expect(contentHash("abc")).toBe(contentHash("abc"));
    expect(contentHash("abc")).not.toBe(contentHash("abd"));
    expect(contentHash("x")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("classifyChange", () => {
  const prev = { u1: "h1", u2: "h2" };
  it("classifies new / unchanged / changed against a prior crawl", () => {
    expect(classifyChange("u3", "hx", prev)).toBe("new");
    expect(classifyChange("u1", "h1", prev)).toBe("unchanged");
    expect(classifyChange("u2", "hZ", prev)).toBe("changed");
  });
  it("returns undefined when there is no prior map", () => {
    expect(classifyChange("u1", "h1", undefined)).toBeUndefined();
  });
});

describe("removedUrls", () => {
  it("lists prior URLs not seen this crawl", () => {
    expect(removedUrls({ a: "1", b: "2", c: "3" }, ["a", "c"])).toEqual(["b"]);
  });
  it("is empty without a prior map", () => {
    expect(removedUrls(undefined, ["a"])).toEqual([]);
  });
});

describe("dataHash", () => {
  it("is invariant to object key order, recursively", () => {
    const a = dataHash({ b: 1, a: { d: 2, c: 3 } });
    const b = dataHash({ a: { c: 3, d: 2 }, b: 1 });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is sensitive to array order (arrays are data, not sets)", () => {
    expect(dataHash({ items: [1, 2] })).not.toBe(dataHash({ items: [2, 1] }));
  });

  it("distinguishes values and handles null + nesting", () => {
    expect(dataHash({ a: 1 })).not.toBe(dataHash({ a: "1" }));
    expect(dataHash(null)).toBe(dataHash(null));
    expect(dataHash({ a: null })).not.toBe(dataHash({}));
    expect(dataHash([{ x: [{ y: 0 }] }])).toBe(dataHash([{ x: [{ y: 0 }] }]));
  });

  it("drops undefined object members (matches JSON semantics)", () => {
    expect(dataHash({ a: 1, gone: undefined })).toBe(dataHash({ a: 1 }));
  });

  it("throws on non-serializable input", () => {
    expect(() => dataHash(undefined)).toThrow();
    expect(() => dataHash(() => 0)).toThrow();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => dataHash(circular)).toThrow();
  });
});

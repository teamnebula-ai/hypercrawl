import { describe, it, expect } from "vitest";
import { contentHash, classifyChange, removedUrls } from "./content-hash.js";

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

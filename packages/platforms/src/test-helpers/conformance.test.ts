import { describe, it, expect } from "vitest";
import { checkResultShape, checkProviderShape } from "./conformance.js";
import type { PlatformProvider } from "../types.js";

const good: PlatformProvider = {
  id: "good",
  capabilities: ["profile"],
  matches: () => true,
  fetch: async () => ({
    kind: "profile",
    records: [{ id: "a", fields: { followers: 10 } }],
    costUsd: 0,
    engine: "native",
  }),
};

describe("checkProviderShape", () => {
  it("accepts a well-formed provider", () => {
    expect(checkProviderShape(good)).toEqual([]);
  });

  it("rejects an empty id", () => {
    expect(checkProviderShape({ ...good, id: "" })).toContain(
      "id must be a non-empty string",
    );
  });

  it("rejects an empty capability list", () => {
    expect(checkProviderShape({ ...good, capabilities: [] })).toContain(
      "capabilities must be non-empty",
    );
  });
});

describe("checkResultShape", () => {
  it("accepts a well-formed result", () => {
    expect(
      checkResultShape({
        kind: "profile",
        records: [{ id: "a", fields: {} }],
        costUsd: 0,
        engine: "native",
      }),
    ).toEqual([]);
  });

  it("rejects a negative cost", () => {
    expect(
      checkResultShape({ kind: "profile", records: [], costUsd: -1, engine: "native" }),
    ).toContain("costUsd must be a finite number >= 0");
  });

  it("rejects an empty engine string", () => {
    expect(
      checkResultShape({ kind: "profile", records: [], costUsd: 0, engine: "" }),
    ).toContain("engine must be a non-empty string");
  });

  it("rejects a record with no id", () => {
    expect(
      checkResultShape({
        kind: "profile",
        records: [{ id: "", fields: {} }],
        costUsd: 0,
        engine: "native",
      }),
    ).toContain("records[0].id must be a non-empty string");
  });

  it("rejects prose-only output: html present but no record carries fields", () => {
    expect(
      checkResultShape({
        kind: "profile",
        records: [
          { id: "a", fields: {} },
          { id: "b", fields: {} },
        ],
        costUsd: 0,
        engine: "native",
        html: "<h1>Some prose</h1>",
      }),
    ).toContain("html supplied but no record carries structured fields");
  });
});

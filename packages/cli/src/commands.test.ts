import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctor, toolsCmd } from "./commands.js";

const dir = mkdtempSync(join(tmpdir(), "hc-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("doctor", () => {
  it("reports node + data dir + anthropic key status", async () => {
    const out = await doctor({ HYPERCRAWL_DATA_DIR: join(dir, "d1"), ANTHROPIC_API_KEY: "sk-x" });
    expect(out).toContain("Node");
    expect(out).toContain(join(dir, "d1"));
    expect(out).toContain("Anthropic key: present");
  });
  it("flags a missing anthropic key", async () => {
    const out = await doctor({ HYPERCRAWL_DATA_DIR: join(dir, "d2") });
    expect(out).toContain("Anthropic key: MISSING");
  });
});

describe("toolsCmd", () => {
  it("reports an empty registry on a fresh data dir", () => {
    const out = toolsCmd({ HYPERCRAWL_DATA_DIR: join(dir, "d3") }, undefined);
    expect(out).toContain("No tools");
  });
});

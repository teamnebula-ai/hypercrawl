import { describe, it, expect } from "vitest";
import { loadConfig } from "./config.js";

describe("loadConfig", () => {
  it("uses HYPERCRAWL_DATA_DIR when set", () => {
    const cfg = loadConfig({ HYPERCRAWL_DATA_DIR: "/tmp/hc-test" });
    expect(cfg.dataDir).toBe("/tmp/hc-test");
    expect(cfg.dbPath).toBe("/tmp/hc-test/registry.db");
  });
  it("falls back to GHOST_DATA_DIR for legacy compatibility", () => {
    const cfg = loadConfig({ GHOST_DATA_DIR: "/tmp/legacy" });
    expect(cfg.dataDir).toBe("/tmp/legacy");
  });
  it("defaults wsPort to 9867 and reads HYPERCRAWL_WS_PORT", () => {
    expect(loadConfig({}).wsPort).toBe(9867);
    expect(loadConfig({ HYPERCRAWL_WS_PORT: "9999" }).wsPort).toBe(9999);
  });
  it("reports whether an Anthropic key is present without exposing it", () => {
    expect(loadConfig({ ANTHROPIC_API_KEY: "sk-abc" }).hasAnthropicKey).toBe(true);
    expect(loadConfig({}).hasAnthropicKey).toBe(false);
    expect(Object.values(loadConfig({ ANTHROPIC_API_KEY: "sk-abc" }))).not.toContain("sk-abc");
  });
});

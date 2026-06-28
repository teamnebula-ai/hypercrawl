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
  it("falls back to the default wsPort when the env var is non-numeric (never NaN)", () => {
    // `Number("abc") === NaN`; the `?? default` only guards `undefined`, so a
    // malformed value (a typo, a trailing comment, "5m", …) used to leak NaN
    // through to `new WebSocketServer({ port: NaN })`, which Node coerces to a
    // RANDOM ephemeral port — the browser-extension bridge then connects to
    // nothing. A bad value must fall back to the documented default instead.
    expect(loadConfig({ HYPERCRAWL_WS_PORT: "abc" }).wsPort).toBe(9867);
    expect(loadConfig({ HYPERCRAWL_WS_PORT: "9867 # ws port" }).wsPort).toBe(9867);
    expect(loadConfig({ GHOST_WS_PORT: "not-a-port" }).wsPort).toBe(9867);
    // a genuine number still wins, even via the legacy key.
    expect(loadConfig({ GHOST_WS_PORT: "9100" }).wsPort).toBe(9100);
  });
  it("defaults and reads cookieSyncTtlMs, falling back on a non-numeric value", () => {
    expect(loadConfig({}).cookieSyncTtlMs).toBe(300000);
    expect(loadConfig({ HYPERCRAWL_COOKIE_SYNC_TTL: "60000" }).cookieSyncTtlMs).toBe(60000);
    // a duration-style typo like "5m" must not become NaN (every TTL comparison
    // against NaN is false → cookies silently never treated as fresh).
    expect(loadConfig({ HYPERCRAWL_COOKIE_SYNC_TTL: "5m" }).cookieSyncTtlMs).toBe(300000);
  });
  it("reports whether an Anthropic key is present without exposing it", () => {
    expect(loadConfig({ ANTHROPIC_API_KEY: "sk-abc" }).hasAnthropicKey).toBe(true);
    expect(loadConfig({}).hasAnthropicKey).toBe(false);
    expect(Object.values(loadConfig({ ANTHROPIC_API_KEY: "sk-abc" }))).not.toContain("sk-abc");
  });
});

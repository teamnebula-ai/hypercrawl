import { describe, it, expect } from "vitest";
import { loadConfig, loadEnvConfig, snapshotFeatureEnabled } from "./config.js";

describe("loadConfig", () => {
  it("uses HYPERCRAWL_DATA_DIR when set", () => {
    const cfg = loadConfig({ HYPERCRAWL_DATA_DIR: "/tmp/hc-test" });
    expect(cfg.dataDir).toBe("/tmp/hc-test");
    expect(cfg.dbPath).toBe("/tmp/hc-test/registry.db");
  });
  it("no longer reads the removed GHOST_DATA_DIR alias, and flags it", () => {
    const cfg = loadConfig({ GHOST_DATA_DIR: "/tmp/legacy" });
    expect(cfg.dataDir).not.toBe("/tmp/legacy");
    expect(cfg.issues.some((i) => i.name === "GHOST_DATA_DIR" && i.level === "warning")).toBe(true);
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
    // the removed legacy key is ignored entirely.
    expect(loadConfig({ GHOST_WS_PORT: "9100" }).wsPort).toBe(9867);
  });
  it("falls back to the default wsPort on a finite-but-invalid port (0/negative/out-of-range/fractional)", () => {
    // A finiteness-only guard is NOT enough for a PORT: a bindable TCP port is an
    // INTEGER in [1, 65535]. Port 0 is the canonical "let the OS pick a RANDOM
    // ephemeral port" — the SAME silent misbinding the NaN guard exists to prevent —
    // and negatives / fractionals / out-of-range (>65535) are never bindable but ARE
    // finite, so they used to sail through pickNum straight into
    // `new WebSocketServer({ port })`, which binds a random port (0) or throws a raw
    // RangeError (out of range). All must fall back to the documented default.
    expect(loadConfig({ HYPERCRAWL_WS_PORT: "0" }).wsPort).toBe(9867);
    expect(loadConfig({ HYPERCRAWL_WS_PORT: "-1" }).wsPort).toBe(9867);
    expect(loadConfig({ HYPERCRAWL_WS_PORT: "65536" }).wsPort).toBe(9867);
    expect(loadConfig({ HYPERCRAWL_WS_PORT: "70000" }).wsPort).toBe(9867);
    expect(loadConfig({ HYPERCRAWL_WS_PORT: "80.5" }).wsPort).toBe(9867);
    // boundaries are valid and kept.
    expect(loadConfig({ HYPERCRAWL_WS_PORT: "1" }).wsPort).toBe(1);
    expect(loadConfig({ HYPERCRAWL_WS_PORT: "65535" }).wsPort).toBe(65535);
    // a whitespace-padded genuine port still parses (Number(" 9000 ") === 9000).
    expect(loadConfig({ HYPERCRAWL_WS_PORT: " 9000 " }).wsPort).toBe(9000);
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
  it("defaults llmProvider to 'anthropic' and honors the valid values", () => {
    expect(loadConfig({}).llmProvider).toBe("anthropic");
    expect(loadConfig({ HYPERCRAWL_LLM_PROVIDER: "anthropic" }).llmProvider).toBe("anthropic");
    expect(loadConfig({ HYPERCRAWL_LLM_PROVIDER: "hermes" }).llmProvider).toBe("hermes");
    expect(loadConfig({ HYPERCRAWL_LLM_PROVIDER: "auto" }).llmProvider).toBe("auto");
    expect(loadConfig({ HYPERCRAWL_LLM_PROVIDER: "cursor" }).llmProvider).toBe("cursor");
  });
  it("falls back to 'anthropic' when HYPERCRAWL_LLM_PROVIDER is unrecognized (never leaks a bad provider)", () => {
    // Same philosophy as the wsPort NaN guard: an env typo ("claude", "openai",
    // "", "HERMES") must not leak downstream where it would silently disable
    // both backends. A bad value falls back to the documented default.
    expect(loadConfig({ HYPERCRAWL_LLM_PROVIDER: "claude" }).llmProvider).toBe("anthropic");
    expect(loadConfig({ HYPERCRAWL_LLM_PROVIDER: "HERMES" }).llmProvider).toBe("anthropic");
    expect(loadConfig({ HYPERCRAWL_LLM_PROVIDER: "" }).llmProvider).toBe("anthropic");
  });
  it("flows the Hermes LLM backend settings through from env, undefined when unset", () => {
    const cfg = loadConfig({
      HERMES_LLM_URL: "https://hermes.example/llm",
      HERMES_LLM_TOKEN: "tok-123",
      HERMES_LLM_MODEL: "gpt-5.4",
    });
    expect(cfg.hermesLlmUrl).toBe("https://hermes.example/llm");
    expect(cfg.hermesLlmToken).toBe("tok-123");
    expect(cfg.hermesLlmModel).toBe("gpt-5.4");
    const empty = loadConfig({});
    expect(empty.hermesLlmUrl).toBeUndefined();
    expect(empty.hermesLlmToken).toBeUndefined();
    expect(empty.hermesLlmModel).toBeUndefined();
  });
  it("loads the WebSocket bind host", () => {
    expect(loadConfig({ HYPERCRAWL_WS_HOST: "127.0.0.1" }).wsHost).toBe("127.0.0.1");
  });

});

describe("HYPERCRAWL_SNAPSHOT (experimental snapshot reads and ref steps)", () => {
  it("is off unless set to 1", () => {
    expect(loadEnvConfig({}).values.HYPERCRAWL_SNAPSHOT).toBe(false);
    expect(snapshotFeatureEnabled({})).toBe(false);
    expect(snapshotFeatureEnabled({ HYPERCRAWL_SNAPSHOT: "0" })).toBe(false);
    expect(snapshotFeatureEnabled({ HYPERCRAWL_SNAPSHOT: "1" })).toBe(true);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

// The real worker, loaded fresh: at startup it must copy the installer's hosted.json into empty
// settings. On 2026-10-14 the call sat inside connect()'s catch block and never ran.
describe("Collector worker startup", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("applies the installer's hosted server and key when Settings are empty", async () => {
    vi.resetModules();
    const state: Record<string, unknown> = {};
    const set = vi.fn(async (v: Record<string, unknown>) => void Object.assign(state, v));
    vi.stubGlobal("chrome", {
      storage: { local: { get: async (keys: string[]) => Object.fromEntries(keys.filter(k => k in state).map(k => [k, state[k]])), set } },
      runtime: { getURL: (p: string) => `chrome-extension://id/${p}` },
      cookies: { getAll: vi.fn(async () => []) },
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ serverUrl: "https://crawl.example.com", apiKey: "hc_test" }) })));
    vi.stubGlobal("WebSocket", class { static OPEN = 1; readyState = 0; send = vi.fn(); });
    // @ts-expect-error The unpacked extension is plain JavaScript.
    await import("../background.js");
    await vi.waitFor(() => expect(state).toMatchObject({ serverUrl: "https://crawl.example.com", apiKey: "hc_test" }));
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The worker re-sends a saved LinkedIn login when Chrome's li_at changes.
type Listener = (...args: unknown[]) => unknown;

describe("Collector worker: LinkedIn login refresh", () => {
  let cookieListeners: Listener[];
  let state: Record<string, unknown>;
  const fetchFn = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ saved: {} }), { status: 200 }));

  beforeEach(async () => {
    vi.resetModules();
    cookieListeners = [];
    fetchFn.mockClear();
    state = { serverUrl: "https://hc.example.test", apiKey: "hc_fixture" };
    vi.stubGlobal("fetch", fetchFn);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (fixture) Chrome/141.0.0.0" });
    vi.stubGlobal("chrome", {
      storage: { local: {
        get: async (keys: string[]) => Object.fromEntries(keys.map(k => [k, state[k]])),
        set: async (patch: Record<string, unknown>) => { Object.assign(state, patch); },
      } },
      cookies: {
        getAll: vi.fn(async () => [{ name: "li_at", value: "v", domain: ".linkedin.com", path: "/" }]),
        onChanged: { addListener: (fn: Listener) => cookieListeners.push(fn) },
      },
    });
    vi.stubGlobal("WebSocket", class { static OPEN = 1; readyState = 0; send = vi.fn(); });
    // @ts-expect-error The unpacked extension is plain JavaScript.
    await import("../background.js");
  });
  afterEach(() => vi.unstubAllGlobals());

  const change = { removed: false, cookie: { name: "li_at", domain: ".linkedin.com" } };

  it("does not send before the person has pressed Save LinkedIn login", async () => {
    for (const l of cookieListeners) await l(change);
    await vi.waitFor(() => expect(cookieListeners).toHaveLength(1));
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("re-sends the LinkedIn cookies and user agent after a save", async () => {
    state.linkedinSaved = true;
    state.linkedinRefreshAt = 0;
    for (const l of cookieListeners) await l(change);
    // The save, then the report of how it went.
    await vi.waitFor(() => expect(fetchFn.mock.calls.map(([url]) => url)).toEqual(["https://hc.example.test/v1/sessions", "https://hc.example.test/v1/extension/events"]));
    expect(fetchFn.mock.calls[1]![1].body).toContain('"flow":"refresh_linkedin"');
    const body = JSON.parse(fetchFn.mock.calls[0]![1].body as string);
    expect(body).toMatchObject({ domain: "linkedin.com", userAgent: "Mozilla/5.0 (fixture) Chrome/141.0.0.0" });
  });
});

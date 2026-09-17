import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const constructed = vi.hoisted(() => ({ count: 0 }));

vi.mock("./browser-sessions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./browser-sessions.js")>();
  class CountingBrowserSessionStore extends actual.BrowserSessionStore {
    constructor(...args: ConstructorParameters<typeof actual.BrowserSessionStore>) {
      super(...args);
      constructed.count += 1;
    }
  }
  return { ...actual, BrowserSessionStore: CountingBrowserSessionStore };
});

const { createServer } = await import("./index.js");
const { BrowserSessionStore } = await import("./browser-sessions.js");

const SWEEP_MS = 60_000;

function serverDeps(extra: Record<string, unknown> = {}) {
  return {
    version: "test",
    tenantId: "local",
    registry: {} as never,
    fetchHtml: async () => "<html></html>",
    ...extra,
  };
}

/**
 * The HTTP transport builds an MCP server for every request. The browser
 * session store and its sweep timer belong to the process: one per request
 * leaks a timer each time and loses every session when its request ends.
 */
describe("browser session store lifetime", () => {
  beforeEach(() => {
    vi.stubEnv("DATABASE_URL", "");
    constructed.count = 0;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // Runs first, before any test builds the process default, so ignoring the
  // injected store would show up as a construction and a timer here.
  it("uses an injected store without building the default one", () => {
    const injected = new BrowserSessionStore({ open: async () => ({}) as never });
    constructed.count = 0;
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

    createServer(serverDeps({ browserSessions: injected }));
    createServer(serverDeps({ browserSessions: injected }));

    expect(setIntervalSpy.mock.calls.filter(([, ms]) => ms === SWEEP_MS)).toHaveLength(0);
    expect(constructed.count).toBe(0);
  });

  it("builds one store and one sweep timer across many request-scoped servers", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

    for (let request = 0; request < 5; request += 1) createServer(serverDeps());

    const sweepTimers = setIntervalSpy.mock.calls.filter(([, ms]) => ms === SWEEP_MS);
    expect(sweepTimers).toHaveLength(1);
    expect(constructed.count).toBe(1);
  });
});

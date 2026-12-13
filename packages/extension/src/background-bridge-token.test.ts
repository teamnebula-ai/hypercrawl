import { afterEach, describe, expect, it, vi } from "vitest";

// The local bridge refuses web origins and, when HYPERCRAWL_BRIDGE_TOKEN is set,
// requires a pairing token. The extension sends the token saved in Settings.
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static urls: string[] = [];
  readyState = FakeSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  send = vi.fn();
  constructor(readonly url: string) { FakeSocket.urls.push(url); }
}

async function boot(stored: Record<string, unknown>) {
  vi.resetModules();
  FakeSocket.urls = [];
  vi.stubGlobal("chrome", {
    storage: { local: { get: async () => stored, set: vi.fn() } },
    runtime: {},
  });
  vi.stubGlobal("WebSocket", FakeSocket);
  // @ts-expect-error The unpacked extension is plain JavaScript.
  await import("../background.js");
  await new Promise((r) => setTimeout(r, 0));
}

afterEach(() => vi.unstubAllGlobals());

describe("Collector bridge pairing token", () => {
  it("connects to the plain bridge URL when no token is saved", async () => {
    await boot({});
    expect(FakeSocket.urls).toEqual(["ws://127.0.0.1:9867"]);
  });

  it("sends the saved token in the query string (browsers cannot set WebSocket headers)", async () => {
    await boot({ bridgeToken: " pair me&x " });
    expect(FakeSocket.urls).toEqual(["ws://127.0.0.1:9867/?token=pair%20me%26x"]);
  });
});

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The local bridge is reached on events only: browser start, install or update,
// and the popup opening. Nothing polls 127.0.0.1 on a timer. Saved logins go to
// the hosted server over HTTPS, so a closed local bridge costs nothing.
type Listener = (...args: unknown[]) => unknown;

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  send = vi.fn();
  constructor(readonly url: string) { FakeSocket.instances.push(this); }
  open() { this.readyState = FakeSocket.OPEN; this.onopen?.(); }
  fail() { this.readyState = FakeSocket.CLOSED; this.onclose?.(); }
}

describe("Collector bridge connects on events, never on a timer", () => {
  let alarmListeners: Listener[];
  let startupListeners: Listener[];
  let installedListeners: Listener[];
  let messageListeners: Listener[];
  let alarms: Map<string, { name: string; periodInMinutes?: number; when?: number }>;
  const fire = async (listeners: Listener[], ...args: unknown[]) => {
    for (const listener of listeners) await listener(...args);
  };

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    FakeSocket.instances = [];
    alarmListeners = [];
    startupListeners = [];
    installedListeners = [];
    messageListeners = [];
    // A 0.8.x install left its 30-second alarm behind; the new worker must clear it.
    alarms = new Map([["collector-reconnect", { name: "collector-reconnect", periodInMinutes: 0.5 }]]);
    vi.stubGlobal("chrome", {
      storage: { local: { get: async () => ({}), set: vi.fn() } },
      cookies: { getAll: vi.fn(async () => []) },
      alarms: {
        get: vi.fn(async (name: string) => alarms.get(name)),
        create: vi.fn(async (name: string, info: { periodInMinutes?: number; when?: number }) => { alarms.set(name, { name, ...info }); }),
        clear: vi.fn(async (name: string) => alarms.delete(name)),
        onAlarm: { addListener: (fn: Listener) => alarmListeners.push(fn) },
      },
      runtime: {
        onStartup: { addListener: (fn: Listener) => startupListeners.push(fn) },
        onInstalled: { addListener: (fn: Listener) => installedListeners.push(fn) },
        onMessage: { addListener: (fn: Listener) => messageListeners.push(fn) },
      },
    });
    vi.stubGlobal("WebSocket", FakeSocket);
    // @ts-expect-error The unpacked extension is plain JavaScript.
    await import("../background.js");
    await vi.advanceTimersByTimeAsync(0);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const bridgeConnect = async () => {
    let reply: unknown;
    for (const listener of messageListeners) {
      listener({ type: "bridge.connect" }, {}, (value: unknown) => { reply = value; });
    }
    await vi.advanceTimersByTimeAsync(0);
    return reply;
  };

  it("registers no repeating alarm and clears the one older versions left", () => {
    expect(alarms.has("collector-reconnect")).toBe(false);
    for (const alarm of alarms.values()) expect(alarm.periodInMinutes).toBeUndefined();
  });

  it("does not retry on a timer after the bridge closes", async () => {
    expect(FakeSocket.instances).toHaveLength(1);
    FakeSocket.instances[0]!.fail();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("connects when the popup opens and the socket is closed", async () => {
    FakeSocket.instances[0]!.fail();
    const reply = await bridgeConnect();
    expect(FakeSocket.instances).toHaveLength(2);
    expect(reply).toEqual({ ok: true });
  });

  it("connects on browser startup and on install when the socket is closed", async () => {
    FakeSocket.instances[0]!.fail();
    await fire(startupListeners);
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.instances[1]!.fail();
    await fire(installedListeners, { reason: "install" });
    expect(FakeSocket.instances).toHaveLength(3);
  });

  it("does not open a second socket while one is connecting or open", async () => {
    await bridgeConnect();
    await fire(startupListeners);
    expect(FakeSocket.instances).toHaveLength(1);
    FakeSocket.instances[0]!.open();
    await bridgeConnect();
    await fire(installedListeners, { reason: "update" });
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it("ignores the retired reconnect alarm if Chrome still delivers it", async () => {
    FakeSocket.instances[0]!.fail();
    await fire(alarmListeners, { name: "collector-reconnect" });
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it("keeps the alarms permission for the one-shot LinkedIn refresh", () => {
    const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
    expect(manifest.permissions).toContain("alarms");
  });
});

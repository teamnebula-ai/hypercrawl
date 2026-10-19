import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// MV3 stops an idle service worker, which drops any pending setTimeout retry.
// These tests check the wake-up paths that bring the bridge connection back.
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

describe("Collector bridge reconnect", () => {
  let alarmListeners: Listener[];
  let startupListeners: Listener[];
  let installedListeners: Listener[];
  let alarms: Map<string, { name: string; periodInMinutes?: number }>;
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
    alarms = new Map();
    vi.stubGlobal("chrome", {
      storage: { local: { get: async () => ({}), set: vi.fn() } },
      cookies: { getAll: vi.fn(async () => []) },
      alarms: {
        get: vi.fn(async (name: string) => alarms.get(name)),
        create: vi.fn(async (name: string, info: { periodInMinutes?: number }) => { alarms.set(name, { name, ...info }); }),
        onAlarm: { addListener: (fn: Listener) => alarmListeners.push(fn) },
      },
      runtime: {
        onStartup: { addListener: (fn: Listener) => startupListeners.push(fn) },
        onInstalled: { addListener: (fn: Listener) => installedListeners.push(fn) },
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

  it("keeps a 30 second wake-up alarm registered", () => {
    expect(alarms.get("collector-reconnect")).toMatchObject({ periodInMinutes: 0.5 });
    expect(alarmListeners).toHaveLength(1);
  });

  it("reconnects on the alarm after the worker lost its retry timer", async () => {
    expect(FakeSocket.instances).toHaveLength(1);
    FakeSocket.instances[0]!.fail();
    // Chrome terminated the worker: the pending setTimeout never fires.
    vi.clearAllTimers();
    await fire(alarmListeners, { name: "collector-reconnect" });
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.instances[1]!.open();
    expect(FakeSocket.instances[1]!.readyState).toBe(FakeSocket.OPEN);
  });

  it("does not open a second socket while one is connecting or open", async () => {
    await fire(alarmListeners, { name: "collector-reconnect" });
    await fire(startupListeners);
    expect(FakeSocket.instances).toHaveLength(1);
    FakeSocket.instances[0]!.open();
    await fire(alarmListeners, { name: "collector-reconnect" });
    await fire(installedListeners, { reason: "update" });
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it("does not let a pending retry open a duplicate after the alarm reconnected", async () => {
    FakeSocket.instances[0]!.fail();
    await fire(alarmListeners, { name: "collector-reconnect" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it("connects on browser startup and on install when the socket is closed", async () => {
    FakeSocket.instances[0]!.fail();
    vi.clearAllTimers();
    await fire(startupListeners);
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.instances[1]!.fail();
    vi.clearAllTimers();
    await fire(installedListeners, { reason: "install" });
    expect(FakeSocket.instances).toHaveLength(3);
  });

  it("ignores unrelated alarms", async () => {
    FakeSocket.instances[0]!.fail();
    vi.clearAllTimers();
    await fire(alarmListeners, { name: "something-else" });
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it("declares the alarms permission", () => {
    const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
    expect(manifest.permissions).toContain("alarms");
  });
});

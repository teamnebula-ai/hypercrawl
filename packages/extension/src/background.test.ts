import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("Collector bridge consent", () => {
  let socket: { onmessage: (event: { data: string }) => Promise<void>; send: ReturnType<typeof vi.fn> };
  const getAll = vi.fn(async () => []);
  let allow: unknown;

  beforeEach(async () => {
    vi.resetModules();
    allow = undefined;
    getAll.mockClear();
    vi.stubGlobal("chrome", {
      storage: { local: { get: async () => ({ allow }), set: vi.fn() } },
      cookies: { getAll },
    });
    vi.stubGlobal("WebSocket", class {
      static OPEN = 1;
      readyState = 1;
      send = vi.fn();
      constructor() { socket = this as unknown as typeof socket; }
    });
    // Exercise the real worker's RPC handler, without a browser or live cookies.
    // @ts-expect-error The unpacked extension is plain JavaScript.
    await import("../background.js");
  });
  afterEach(() => vi.unstubAllGlobals());

  async function request(domain: string) {
    await socket.onmessage({ data: JSON.stringify({ id: "capture", type: "cookies.pull", domain }) });
    return JSON.parse(socket.send.mock.calls[0]![0]);
  }

  it.each([undefined, [], "example.com"])("denies capture with missing, empty or malformed consent: %j", async (value) => {
    allow = value;
    expect(await request("example.com")).toMatchObject({ ok: false });
    expect(getAll).not.toHaveBeenCalled();
  });

  it("does not let a sibling or suffix match an approved domain", async () => {
    allow = ["example.com"];
    expect(await request("otherexample.com")).toMatchObject({ ok: false });
    expect(getAll).not.toHaveBeenCalled();
  });

  it("captures only the explicitly approved domain", async () => {
    allow = ["example.com"];
    expect(await request("example.com")).toMatchObject({ ok: true, result: [] });
    expect(getAll).toHaveBeenCalledExactlyOnceWith({ domain: "example.com" });
  });
  it.each(["linkedin.com", "www.linkedin.com", ".linkedin.com", "LINKEDIN.COM", "jobs.linkedin.com"])("blocks LinkedIn cookie replay even when allowlisted: %s", async domain => {
    allow = [domain];
    expect(await request(domain)).toMatchObject({ ok: false });
    expect(getAll).not.toHaveBeenCalled();
  });
  it("answers linkedin.login with a code only, until the person saved the LinkedIn login", async () => {
    await socket.onmessage({ data: JSON.stringify({ id: "login", type: "linkedin.login" }) });
    expect(JSON.parse(socket.send.mock.calls[0]![0])).toEqual({ id: "login", ok: false, error: "collector_not_enabled" });
    expect(getAll).not.toHaveBeenCalled();
  });
});

import { describe, expect, it, vi } from "vitest";
import { postJson } from "./server.js";

const call = (fetchFn: (url: string, init: RequestInit) => Promise<Response>, over: object = {}) => postJson("https://hc.example.test/v1/sessions", {
  apiKey: "hc_key", body: { a: 1 }, explain: (status, detail) => `${status} ${detail}`, retryMs: 1, fetchFn, ...over,
});
const proxyDown = () => new Response("<h1>Bad gateway</h1>", { status: 502 });

describe("postJson", () => {
  it("tries a save once more when the server was not reached", async () => {
    for (const first of [async () => { throw new TypeError("Failed to fetch"); }, async () => proxyDown()]) {
      const fetchFn = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockImplementationOnce(first).mockResolvedValueOnce(Response.json({ ok: 1 }));
      expect(await call(fetchFn, { retry: true })).toEqual({ ok: 1 });
      expect(fetchFn).toHaveBeenCalledTimes(2);
    }
  });

  it("gives up after the second try and never repeats the server's own answer or an unrepeatable call", async () => {
    const offline = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
    await expect(call(offline, { retry: true })).rejects.toMatchObject({ reason: "network", message: expect.stringContaining("hc.example.test") });
    expect(offline).toHaveBeenCalledTimes(2);
    const refused = vi.fn(async () => Response.json({ error: "profile would not open" }, { status: 503 }));
    await expect(call(refused, { retry: true })).rejects.toMatchObject({ reason: "server_error", message: "503 profile would not open" });
    expect(refused).toHaveBeenCalledTimes(1);
    const once = vi.fn(async () => proxyDown());
    await expect(call(once)).rejects.toMatchObject({ reason: "server_error" });
    expect(once).toHaveBeenCalledTimes(1);
  });

  it("stops waiting at the time limit, without a second try", async () => {
    const hang = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
    }));
    await expect(call(hang, { retry: true, timeoutMs: 20 })).rejects.toMatchObject({ reason: "timeout" });
    expect(hang).toHaveBeenCalledTimes(1);
  });
});

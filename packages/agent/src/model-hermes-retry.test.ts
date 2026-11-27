import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHermesAgentModel } from "./model-hermes.js";

/** Minimal fetch Response stand-in. */
const res = (status: number, body: unknown) =>
  ({ status, ok: status >= 200 && status < 300, json: async () => body }) as unknown as Response;

const ask = (opts: Parameters<typeof createHermesAgentModel>[0]) =>
  createHermesAgentModel(opts).step([{ role: "user", content: [{ type: "text", text: "hi" }] }] as never, []);

describe("hermes transport retry", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("retries a thrown fetch (the NXDOMAIN case) and succeeds", async () => {
    // The motivating incident: Funnel DNS intermittently NXDOMAINs while
    // general DNS is fine, so attempt 1 throws and attempt 2 works.
    const f = vi.fn()
      .mockRejectedValueOnce(new Error("getaddrinfo ENOTFOUND"))
      .mockResolvedValueOnce(res(200, { text: '{"tool":"finish","input":{}}' }));
    vi.stubGlobal("fetch", f);

    await ask({ baseUrl: "http://h", retries: 2, timeoutMs: 500 });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("retries 5xx and 429", async () => {
    for (const status of [500, 503, 429]) {
      const f = vi.fn()
        .mockResolvedValueOnce(res(status, {}))
        .mockResolvedValueOnce(res(200, { text: '{"tool":"finish","input":{}}' }));
      vi.stubGlobal("fetch", f);
      await ask({ baseUrl: "http://h", retries: 2, timeoutMs: 500 });
      expect(f, `status ${status} should retry`).toHaveBeenCalledTimes(2);
    }
  });

  it("does NOT retry 401 — a bad token will not fix itself", async () => {
    // Retrying auth failures turns a clear immediate error into a slow one AND
    // delays the failover to Anthropic that should happen instead.
    const f = vi.fn().mockResolvedValue(res(401, {}));
    vi.stubGlobal("fetch", f);

    await expect(ask({ baseUrl: "http://h", retries: 2, timeoutMs: 500 })).rejects.toThrow();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("does NOT retry 400", async () => {
    const f = vi.fn().mockResolvedValue(res(400, {}));
    vi.stubGlobal("fetch", f);
    await expect(ask({ baseUrl: "http://h", retries: 2, timeoutMs: 500 })).rejects.toThrow();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("names the unreachable shim URL and the network cause when every attempt throws", async () => {
    // A dead Funnel host surfaced as a bare "fetch failed" in acquire attempts,
    // which hid which shim was down. The final error must say where and why.
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND h"), { code: "ENOTFOUND" });
    const f = vi.fn().mockRejectedValue(Object.assign(new TypeError("fetch failed"), { cause }));
    vi.stubGlobal("fetch", f);
    await expect(ask({ baseUrl: "http://h", retries: 1, timeoutMs: 500 })).rejects.toThrow(
      /hermes unreachable at http:\/\/h\/llm\/generate: fetch failed \(ENOTFOUND\)/,
    );
  });

  it("gives up after the configured number of retries", async () => {
    const f = vi.fn().mockRejectedValue(new Error("ENOTFOUND"));
    vi.stubGlobal("fetch", f);
    await expect(ask({ baseUrl: "http://h", retries: 2, timeoutMs: 500 })).rejects.toThrow();
    expect(f).toHaveBeenCalledTimes(3); // 1 initial + 2 retries
  });

  it("retries: 0 disables retrying entirely", async () => {
    const f = vi.fn().mockRejectedValue(new Error("ENOTFOUND"));
    vi.stubGlobal("fetch", f);
    await expect(ask({ baseUrl: "http://h", retries: 0, timeoutMs: 500 })).rejects.toThrow();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("passes an abort signal so a hung socket cannot hang the tier", async () => {
    const f = vi.fn().mockResolvedValue(res(200, { text: '{"tool":"finish","input":{}}' }));
    vi.stubGlobal("fetch", f);
    await ask({ baseUrl: "http://h", retries: 0, timeoutMs: 1234 });
    expect(f.mock.calls[0]?.[1]?.signal).toBeDefined();
  });
});

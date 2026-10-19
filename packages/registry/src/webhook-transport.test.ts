/** Offline transport tests; socket validation uses a blocklist before any connect. */
import { describe, expect, it, vi } from "vitest";
import { BlockList, createConnection } from "node:net";
import { createPinnedDeliveryFetch, createPinnedLookup, type DeliveryFetch } from "./webhook-transport.js";

const target = { address: "93.184.216.34", family: 4 as const };
const other = { address: "2001:4860:4860::8888", family: 6 as const };
const url = "https://hook.example/x";
function request(): Parameters<DeliveryFetch>[1] {
  return { method: "POST", headers: { "Content-Type": "application/json" },
    body: "{}", signal: new AbortController().signal, redirect: "error", addresses: [target] };
}

describe("pinned lookup", () => {
  it.each([target, other])("returns the scalar answer for family $family", (answer) => {
    const callback = vi.fn();
    createPinnedLookup(answer)("hook.example", { all: false }, callback);
    expect(callback).toHaveBeenCalledWith(null, answer.address, answer.family);
  });

  it.each([target, other])("returns an address array when Node requests all for family $family", (answer) => {
    const callback = vi.fn();
    createPinnedLookup(answer)("hook.example", { all: true }, callback);
    expect(callback).toHaveBeenCalledWith(null, [answer]);
  });

  it("satisfies the real Node family-selection callback without a network connection", async () => {
    const blockList = new BlockList();
    blockList.addSubnet("0.0.0.0", 0, "ipv4");
    blockList.addSubnet("::", 0, "ipv6");
    const code = await new Promise<string | undefined>((resolve) => {
      const socket = createConnection({ host: "hook.example", port: 443,
        autoSelectFamily: true, lookup: createPinnedLookup(target), blockList,
        signal: AbortSignal.timeout(1000) });
      socket.once("error", (error: NodeJS.ErrnoException) => {
        socket.destroy();
        resolve(error.code);
      });
    });
    expect(code).toBe("ERR_IP_BLOCKED");
  });
});

describe("pinned fetch", () => {
  it("preserves the URL and body, forces redirect rejection, and closes on cancellation once", async () => {
    const close = vi.fn(async () => {});
    const cancel = vi.fn(async () => {});
    const fetchImpl = vi.fn(async () => ({ status: 200, body: { cancel } }));
    const agent = { close };
    const factory = vi.fn(() => agent);
    const init = request();
    const response = await createPinnedDeliveryFetch(fetchImpl, factory)(url, init);
    expect(factory).toHaveBeenCalledWith(target);
    expect(fetchImpl).toHaveBeenCalledWith(url, {
      method: "POST", headers: init.headers, body: init.body, signal: init.signal,
      redirect: "error", dispatcher: agent,
    });
    expect(close).not.toHaveBeenCalled();
    await Promise.all([response.body!.cancel(), response.body!.cancel()]);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes an agent when the response has no body", async () => {
    const close = vi.fn(async () => {});
    const fetch = createPinnedDeliveryFetch(async () => ({ status: 204 }), () => ({ close }));
    const response = await fetch(url, request());
    expect(response.status).toBe(204);
    expect(close).not.toHaveBeenCalled();
    await response.body!.cancel();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("falls back only across vetted addresses and closes failed agents", async () => {
    const close = vi.fn(async () => {});
    const factory = vi.fn(() => ({ close }));
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(new Error("unreachable"))
      .mockResolvedValueOnce({ status: 204 });
    const response = await createPinnedDeliveryFetch(fetchImpl, factory)(url, { ...request(), addresses: [other, target] });
    expect(factory.mock.calls).toEqual([[other], [target]]);
    expect(close).toHaveBeenCalledTimes(1);
    await response.body!.cancel();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("returns the final network error after exhausting addresses", async () => {
    const error = new Error("offline");
    const close = vi.fn(async () => {});
    const fetch = createPinnedDeliveryFetch(async () => { throw error; }, () => ({ close }));
    await expect(fetch(url, request())).rejects.toBe(error);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("rejects empty targets and HTTP before creating agents", async () => {
    const factory = vi.fn(() => ({ close: async () => {} }));
    const fetch = createPinnedDeliveryFetch(async () => ({ status: 204 }), factory);
    await expect(fetch(url, { ...request(), addresses: [] })).rejects.toThrow("no vetted address");
    await expect(fetch("http://hook.example/x", request())).rejects.toThrow("requires HTTPS");
    expect(factory).not.toHaveBeenCalled();
  });

  it("honors an already aborted signal without creating an agent", async () => {
    const controller = new AbortController();
    const error = new Error("deadline");
    controller.abort(error);
    const factory = vi.fn(() => ({ close: async () => {} }));
    const fetch = createPinnedDeliveryFetch(async () => ({ status: 204 }), factory);
    await expect(fetch(url, { ...request(), signal: controller.signal })).rejects.toBe(error);
    expect(factory).not.toHaveBeenCalled();
  });

  it("stops fallback when the caller aborts during a request", async () => {
    const controller = new AbortController();
    const error = new Error("deadline");
    const close = vi.fn(async () => {});
    const factory = vi.fn(() => ({ close }));
    const fetch = createPinnedDeliveryFetch(async () => { controller.abort(error); throw error; }, factory);
    await expect(fetch(url, { ...request(), signal: controller.signal, addresses: [target, other] })).rejects.toBe(error);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes the agent even when body cancellation fails", async () => {
    const error = new Error("body cancelled");
    const close = vi.fn(async () => {});
    const fetch = createPinnedDeliveryFetch(async () => ({ status: 200,
      body: { cancel: async () => { throw error; } } }), () => ({ close }));
    const response = await fetch(url, request());
    await expect(response.body!.cancel()).rejects.toBe(error);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([new Error("cancellation failed"), undefined])("preserves cancellation and cleanup failures for %j", async (cancelError) => {
    const cleanupError = new Error("cleanup failed");
    const cancel = vi.fn(async () => { throw cancelError; });
    const close = vi.fn(async () => { throw cleanupError; });
    const fetch = createPinnedDeliveryFetch(async () => ({ status: 200, body: { cancel } }), () => ({ close }));
    const response = await fetch(url, request());
    const cancellation = response.body!.cancel();
    expect(response.body!.cancel()).toBe(cancellation);
    await expect(cancellation).rejects.toBeInstanceOf(AggregateError);
    await expect(cancellation).rejects.toMatchObject({ errors: [cancelError, cleanupError] });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not issue another POST when cleanup of a successful bodyless response fails", async () => {
    const error = new Error("cleanup failed");
    const close = vi.fn(async () => { throw error; });
    const fetchImpl = vi.fn(async () => ({ status: 204 }));
    const fetch = createPinnedDeliveryFetch(fetchImpl, () => ({ close }));
    const response = await fetch(url, { ...request(), addresses: [target, other] });
    expect(response.status).toBe(204);
    const cancellation = response.body!.cancel();
    expect(response.body!.cancel()).toBe(cancellation);
    await expect(cancellation).rejects.toBe(error);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("preserves request and cleanup errors when both fail", async () => {
    const requestError = new Error("offline");
    const cleanupError = new Error("cleanup failed");
    const fetch = createPinnedDeliveryFetch(async () => { throw requestError; },
      () => ({ close: async () => { throw cleanupError; } }));
    await expect(fetch(url, request())).rejects.toMatchObject({ errors: [requestError, cleanupError] });
  });
});

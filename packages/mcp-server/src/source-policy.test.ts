import { describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import {
  fetchPublicSource,
  isPublicAddress,
  requestPinned,
} from "./source-policy.js";

describe("analyze source egress policy", () => {
  it.each([
    "127.0.0.1", "10.0.0.1", "169.254.169.254", "192.168.1.1",
    "::1", "::a9fe:a9fe", "::ffff:127.0.0.1", "::ffff:7f00:1",
    "64:ff9b::7f00:1", "2001::7f00:1", "2002:7f00:1::",
    "fc00::1", "fec0::1", "fe80::1",
  ])("rejects non-public address %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it("accepts public addresses", () => {
    expect(isPublicAddress("8.8.8.8")).toBe(true);
    expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
  });

  it("pins the GET connection to the address that passed validation", async () => {
    const lookup = vi.fn(async () => [{ address: "8.8.8.8", family: 4 }]);
    const requestImpl = vi.fn(async () => ({
      status: 200,
      location: null,
      contentType: "text/html",
      body: "<h1>public</h1>",
    }));
    const out = await fetchPublicSource("https://public.test/page", lookup, requestImpl);
    expect(out).toMatchObject({ url: "https://public.test/page", body: "<h1>public</h1>" });
    expect(requestImpl).toHaveBeenCalledWith(
      new URL("https://public.test/page"),
      { address: "8.8.8.8", family: 4 },
      expect.objectContaining({ timeoutMs: expect.any(Number), maxBodyBytes: 5_000_000, signal: expect.any(AbortSignal) }),
    );
  });

  it("rejects mixed public and private DNS answers before connecting", async () => {
    const lookup = vi.fn(async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "::ffff:127.0.0.1", family: 6 },
    ]);
    const requestImpl = vi.fn();

    await expect(fetchPublicSource("https://mixed.test/", lookup, requestImpl)).resolves.toBeNull();
    expect(requestImpl).not.toHaveBeenCalled();
  });

  it("uses the pinned address with Node's default HTTP transport", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("pinned transport");
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });

    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("test server has no TCP address");
      await expect(requestPinned(
        new URL(`http://public.test:${address.port}/page`),
        { address: "127.0.0.1", family: 4 },
        { timeoutMs: 1_000, maxBodyBytes: 1_000 },
      )).resolves.toMatchObject({
        status: 200,
        body: "pinned transport",
        contentType: "text/plain",
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it("aborts a real pinned transport when the response misses its deadline", async () => {
    const server = createServer(() => {});
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });

    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("test server has no TCP address");
      await expect(requestPinned(
        new URL(`http://public.test:${address.port}/slow`),
        { address: "127.0.0.1", family: 4 },
        { timeoutMs: 25, maxBodyBytes: 1_000 },
      )).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it("rejects a real pinned response that exceeds the body limit", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("x".repeat(2_000));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });

    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("test server has no TCP address");
      await expect(requestPinned(
        new URL(`http://public.test:${address.port}/large`),
        { address: "127.0.0.1", family: 4 },
        { timeoutMs: 1_000, maxBodyBytes: 32 },
      )).rejects.toThrow("public source response exceeds size limit");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it("rejects a GET-only redirect to a private host before connecting to it", async () => {
    const lookup = vi.fn(async (hostname: string) => [{
      address: hostname === "public.test" ? "8.8.8.8" : "169.254.169.254",
      family: 4,
    }]);
    const requestImpl = vi.fn(async () => ({
      status: 302,
      location: "http://metadata.test/latest",
      contentType: null,
      body: "",
    }));
    await expect(fetchPublicSource("https://public.test/start", lookup, requestImpl)).resolves.toBeNull();
    expect(requestImpl).toHaveBeenCalledOnce();
  });

  it("follows a public relative redirect and revalidates the destination", async () => {
    const lookup = vi.fn(async () => [{ address: "8.8.8.8", family: 4 }]);
    const requestImpl = vi
      .fn()
      .mockResolvedValueOnce({ status: 302, location: "/final", contentType: null, body: "" })
      .mockResolvedValueOnce({ status: 200, location: null, contentType: "text/plain", body: "done" });

    await expect(fetchPublicSource("https://public.test/start", lookup, requestImpl)).resolves.toEqual({
      url: "https://public.test/final",
      status: 200,
      contentType: "text/plain",
      body: "done",
    });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(requestImpl).toHaveBeenCalledTimes(2);
  });

  it("stops at the configured redirect limit", async () => {
    const lookup = vi.fn(async () => [{ address: "8.8.8.8", family: 4 }]);
    const requestImpl = vi.fn(async () => ({
      status: 302,
      location: "/again",
      contentType: null,
      body: "",
    }));

    await expect(fetchPublicSource(
      "https://public.test/start",
      lookup,
      requestImpl,
      { maxRedirects: 1 },
    )).resolves.toBeNull();
    expect(requestImpl).toHaveBeenCalledTimes(2);
  });

  it("settles while DNS remains pending after caller cancellation", async () => {
    const controller = new AbortController();
    let resolveDns!: (addresses: { address: string; family: number }[]) => void;
    const lookup = vi.fn(() => new Promise<{ address: string; family: number }[]>(resolve => { resolveDns = resolve; }));
    const requestImpl = vi.fn();
    const result = fetchPublicSource("https://public.test/", lookup, requestImpl, { signal: controller.signal });
    await Promise.resolve();
    controller.abort();
    await expect(result).resolves.toBeNull();
    resolveDns([{ address: "8.8.8.8", family: 4 }]);
    await Promise.resolve();
    expect(requestImpl).not.toHaveBeenCalled();
  });
  it("bounds unresolved DNS by the overall deadline", async () => {
    vi.useFakeTimers();
    try {
      const requestImpl = vi.fn();
      const result = fetchPublicSource("https://public.test/", () => new Promise(() => {}), requestImpl, { timeoutMs: 20 });
      await vi.advanceTimersByTimeAsync(20);
      await expect(result).resolves.toBeNull();
      expect(requestImpl).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("does not start DNS for an aborted caller", async () => {
    const controller = new AbortController(); controller.abort();
    const lookup = vi.fn(); const requestImpl = vi.fn();
    await expect(fetchPublicSource("https://public.test/", lookup, requestImpl, { signal: controller.signal })).resolves.toBeNull();
    expect(lookup).not.toHaveBeenCalled(); expect(requestImpl).not.toHaveBeenCalled();
  });

  it("settles cancellation for an injected transport and consumes its late rejection", async () => {
    const controller = new AbortController();
    let rejectRequest!: (error: Error) => void;
    const requestImpl = vi.fn(() => new Promise<never>((_, reject) => { rejectRequest = reject; }));
    const result = fetchPublicSource("https://8.8.8.8/", undefined, requestImpl, { signal: controller.signal });
    await vi.waitFor(() => expect(requestImpl).toHaveBeenCalledOnce());
    controller.abort();
    await expect(result).resolves.toBeNull();
    rejectRequest(new Error("late failure"));
    await Promise.resolve();
  });
  it("shares the overall deadline across redirects and DNS", async () => {
    vi.useFakeTimers();
    try {
      const lookup = vi.fn().mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }])
        .mockImplementationOnce(() => new Promise(() => {}));
      const requestImpl = vi.fn(async () => {
        await new Promise(resolve => setTimeout(resolve, 15));
        return { status: 302, location: "/again", contentType: null, body: "" };
      });
      const result = fetchPublicSource("https://public.test/", lookup, requestImpl, { timeoutMs: 20 });
      await vi.advanceTimersByTimeAsync(20);
      await expect(result).resolves.toBeNull();
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(requestImpl).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("rejects invalid limits before DNS or transport dispatch", async () => {
    const lookup = vi.fn(); const requestImpl = vi.fn();
    for (const opts of [{ timeoutMs: 0 }, { timeoutMs: 2_147_483_648 }, { maxRedirects: -1 },
      { maxRedirects: 0.5 }, { maxBodyBytes: 0 }, { maxBodyBytes: Number.NaN }]) {
      await expect(fetchPublicSource("https://public.test/", lookup, requestImpl, opts)).resolves.toBeNull();
    }
    expect(lookup).not.toHaveBeenCalled(); expect(requestImpl).not.toHaveBeenCalled();
  });

});

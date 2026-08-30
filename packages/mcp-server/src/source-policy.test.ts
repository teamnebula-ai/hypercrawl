import { describe, expect, it, vi } from "vitest";
import { isPublicAddress, resolvePublicSourceUrl, validatePublicSourceUrl } from "./source-policy.js";

describe("analyze source egress policy", () => {
  it.each([
    "127.0.0.1", "10.0.0.1", "169.254.169.254", "192.168.1.1",
    "::1", "fc00::1", "fe80::1",
  ])("rejects non-public address %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it("accepts public addresses", () => {
    expect(isPublicAddress("8.8.8.8")).toBe(true);
    expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
  });

  it("rejects credentials and private DNS answers", async () => {
    const lookup = vi.fn(async () => [{ address: "10.0.0.8", family: 4 }]);
    await expect(validatePublicSourceUrl("https://user:pass@example.com/x", lookup)).resolves.toBe(false);
    await expect(validatePublicSourceUrl("https://example.com/x", lookup)).resolves.toBe(false);
  });

  it("accepts a hostname only when every answer is public", async () => {
    const publicLookup = vi.fn(async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "2606:4700:4700::1111", family: 6 },
    ]);
    await expect(validatePublicSourceUrl("https://example.com/x", publicLookup)).resolves.toBe(true);
  });

  it("rejects DNS failures and mixed public/private answers", async () => {
    const failedLookup = vi.fn(async () => { throw new Error("NXDOMAIN"); });
    const mixedLookup = vi.fn(async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.8", family: 4 },
    ]);
    await expect(validatePublicSourceUrl("https://missing.test/", failedLookup)).resolves.toBe(false);
    await expect(validatePublicSourceUrl("https://mixed.test/", mixedLookup)).resolves.toBe(false);
  });

  it("validates every redirect hop and rejects a private destination", async () => {
    const lookup = vi.fn(async (hostname: string) => [{
      address: hostname === "public.test" ? "8.8.8.8" : "10.0.0.8",
      family: 4,
    }]);
    const fetchImpl = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: "http://private.test/admin" },
    })) as unknown as typeof fetch;
    await expect(resolvePublicSourceUrl("https://public.test/start", lookup, fetchImpl)).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("returns the terminal public redirect URL", async () => {
    const lookup = vi.fn(async () => [{ address: "8.8.8.8", family: 4 }]);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "/final" } }))
      .mockResolvedValueOnce(new Response(null, { status: 200 })) as unknown as typeof fetch;
    await expect(resolvePublicSourceUrl("https://public.test/start", lookup, fetchImpl))
      .resolves.toBe("https://public.test/final");
  });
});

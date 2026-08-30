import { describe, expect, it, vi } from "vitest";
import { assertSafeWebhookUrl, UnsafeWebhookUrlError } from "./webhook-url-guard.js";

describe("assertSafeWebhookUrl", () => {
  it("requires HTTPS", async () => {
    await expect(assertSafeWebhookUrl("http://example.com/hook")).rejects.toThrow(
      UnsafeWebhookUrlError
    );
  });

  it.each([
    ["https://127.0.0.1/hook", "127.0.0.1"],
    ["https://10.1.2.3/hook", "10.1.2.3"],
    ["https://169.254.169.254/latest/meta-data", "169.254.169.254"],
    ["https://[::1]/hook", "::1"],
  ])("rejects a private address in %s", async (url) => {
    await expect(assertSafeWebhookUrl(url)).rejects.toThrow(UnsafeWebhookUrlError);
  });

  it("rejects a hostname when any DNS answer is private", async () => {
    const resolve = vi.fn().mockResolvedValue([{ address: "93.184.216.34" }, { address: "10.0.0.8" }]);
    await expect(assertSafeWebhookUrl("https://hooks.example.test/x", resolve)).rejects.toThrow(
      UnsafeWebhookUrlError
    );
  });

  it("fails closed when DNS resolution fails", async () => {
    const resolve = vi.fn().mockRejectedValue(new Error("ENOTFOUND"));
    await expect(assertSafeWebhookUrl("https://missing.example.test/x", resolve)).rejects.toThrow(
      UnsafeWebhookUrlError
    );
  });

  it("accepts HTTPS when every DNS answer is public", async () => {
    const resolve = vi.fn().mockResolvedValue([{ address: "93.184.216.34" }]);
    await expect(
      assertSafeWebhookUrl("https://hooks.example.test/x", resolve)
    ).resolves.toBeUndefined();
  });
});

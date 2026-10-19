/**
 * Check HTTPS and address-range validation with defensive IP fixtures and
 * injected DNS answers. These tests do not contact a database or network.
 */

import { describe, it, expect } from "vitest";
import {
  assertSafeWebhookUrl,
  resolveSafeWebhookUrl,
  validateWebhookUrl,
  UnsafeWebhookUrlError,
} from "./webhook-url-guard.js";

describe("assertSafeWebhookUrl", () => {
  it("rejects non-https schemes", async () => {
    await expect(assertSafeWebhookUrl("http://example.com/hook")).rejects.toThrow(
      UnsafeWebhookUrlError
    );
    await expect(assertSafeWebhookUrl("ftp://example.com/hook")).rejects.toThrow(
      UnsafeWebhookUrlError
    );
  });

  it("rejects an unparseable url", async () => {
    await expect(assertSafeWebhookUrl("not a url")).rejects.toThrow(UnsafeWebhookUrlError);
  });

  it.each([
    "https://fixture-user:fixture-password@hook.example/x",
    "https://fixture-user@hook.example/x",
    "http://fixture-user:fixture-password@hook.example/x",
  ])("rejects unsupported userinfo without DNS or credential echoes: %s", async (url) => {
    let resolverCalled = false;
    const error = await resolveSafeWebhookUrl(url, async () => {
      resolverCalled = true;
      return [{ address: "93.184.216.34", family: 4 }];
    }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(UnsafeWebhookUrlError);
    expect((error as Error).message).toBe("webhook URL userinfo is not supported");
    expect(resolverCalled).toBe(false);
  });

  it("preserves query parameters when branding a supported URL", async () => {
    const url = "https://hook.example/x?token=fixture";
    await expect(validateWebhookUrl(url, async () => [
      { address: "93.184.216.34", family: 4 },
    ])).resolves.toBe(url);
  });

  it.each([
    "https://fixture-user:fixture-password@",
    "http://hook.example/x?token=fixture-private-token",
    "https://127.0.0.1/x?token=fixture-private-token",
    "https://hook.example/x?token=fixture-private-token",
  ])("omits supplied URL values from validation errors: %s", async (url) => {
    const error = await resolveSafeWebhookUrl(url, async () => [
      { address: "127.0.0.1", family: 4 },
    ]).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(UnsafeWebhookUrlError);
    expect((error as Error).message).not.toContain(url);
    expect((error as Error).message).not.toMatch(/fixture-(user|password|private-token)/);
  });

  it("rejects loopback IP literals", async () => {
    await expect(assertSafeWebhookUrl("https://127.0.0.1/hook")).rejects.toThrow(
      UnsafeWebhookUrlError
    );
    await expect(assertSafeWebhookUrl("https://[::1]/hook")).rejects.toThrow(
      UnsafeWebhookUrlError
    );
  });

  it("rejects RFC1918 private IP literals", async () => {
    await expect(assertSafeWebhookUrl("https://10.0.0.5/hook")).rejects.toThrow(
      UnsafeWebhookUrlError
    );
    await expect(assertSafeWebhookUrl("https://172.16.0.5/hook")).rejects.toThrow(
      UnsafeWebhookUrlError
    );
    await expect(assertSafeWebhookUrl("https://192.168.1.5/hook")).rejects.toThrow(
      UnsafeWebhookUrlError
    );
  });

  it("rejects link-local IP literals", async () => {
    await expect(assertSafeWebhookUrl("https://169.254.169.254/hook")).rejects.toThrow(
      UnsafeWebhookUrlError
    );
    for (const address of ["fe80::1", "fe90::1", "fea0::1", "febf::1"]) {
      await expect(assertSafeWebhookUrl(`https://[${address}]/hook`)).rejects.toThrow(
        UnsafeWebhookUrlError
      );
    }
  });

  it("rejects non-public shared, benchmark, multicast, and reserved IPv4 literals", async () => {
    for (const address of ["100.64.0.1", "198.18.0.1", "224.0.0.1", "240.0.0.1"]) {
      await expect(assertSafeWebhookUrl(`https://${address}/hook`)).rejects.toThrow(
        UnsafeWebhookUrlError
      );
    }
  });

  it("rejects the IPv6 site-local fec0::/10 range for literals and DNS answers", async () => {
    for (const address of ["fec0::1", "feff::1"]) {
      await expect(assertSafeWebhookUrl(`https://[${address}]/hook`)).rejects.toThrow(
        UnsafeWebhookUrlError
      );
      await expect(assertSafeWebhookUrl("https://hook.example/x", async () => [
        { address, family: 6 },
      ])).rejects.toThrow(UnsafeWebhookUrlError);
    }
  });

  it("rejects hexadecimal IPv4-mapped IPv6 literals that embed a private address", async () => {
    await expect(assertSafeWebhookUrl("https://[::ffff:a00:1]/hook")).rejects.toThrow(
      UnsafeWebhookUrlError
    );
  });

  it.each([
    "0.0.0.0", "10.0.0.5", "127.0.0.1", "100.64.0.1", "169.254.169.254",
    "172.16.0.5", "192.168.1.5", "198.18.0.1", "224.0.0.1", "240.0.0.1",
    "::", "::1", "fe80::1", "fe90::1", "fea0::1", "febf::1",
    "fc00::1", "fd00::1", "ff00::1", "::ffff:127.0.0.1", "::ffff:a00:1",
  ])("rejects private-range fixture %s through DNS", async (address) => {
    const resolver = async () => [{ address, family: address.includes(":") ? 6 as const : 4 as const }];
    await expect(assertSafeWebhookUrl("https://hook.example/x", resolver))
      .rejects.toThrow(UnsafeWebhookUrlError);
  });

  it("rejects expanded DNS representations of loopback and mapped private fixtures", async () => {
    for (const address of ["0:0:0:0:0:0:0:1", "0:0:0:0:0:ffff:a00:1"]) {
      await expect(assertSafeWebhookUrl("https://hook.example/x", async () => [
        { address, family: 6 },
      ])).rejects.toThrow(UnsafeWebhookUrlError);
    }
  });

  it("allows a public IP literal over https", async () => {
    await expect(assertSafeWebhookUrl("https://93.184.216.34/hook")).resolves.toBeUndefined();
  });

  it("allows the public IPv4 fixture in mapped IPv6 form", async () => {
    await expect(assertSafeWebhookUrl("https://[::ffff:93.184.216.34]/hook"))
      .resolves.toBeUndefined();
    const address = "::ffff:93.184.216.34";
    await expect(resolveSafeWebhookUrl("https://hook.example/x", async () => [
      { address, family: 6 },
    ])).resolves.toEqual({ hostname: "hook.example", addresses: [{ address, family: 6 }] });
  });

  it("allows a global IPv6 destination for literals and DNS answers", async () => {
    const address = "2001:4860:4860::8888";
    await expect(assertSafeWebhookUrl(`https://[${address}]/hook`)).resolves.toBeUndefined();
    await expect(resolveSafeWebhookUrl("https://hook.example/x", async () => [
      { address, family: 6 },
    ])).resolves.toEqual({ hostname: "hook.example", addresses: [{ address, family: 6 }] });
  });

  it("rejects private and mixed DNS answers and returns vetted public addresses", async () => {
    const privateResolver = async () => [{ address: "10.0.0.1", family: 4 as const }];
    const mixedResolver = async () => [
      { address: "93.184.216.34", family: 4 as const },
      { address: "169.254.169.254", family: 4 as const },
    ];
    const publicResolver = async () => [{ address: "93.184.216.34", family: 4 as const }];

    await expect(assertSafeWebhookUrl("https://hook.example/x", privateResolver)).rejects.toThrow(
      UnsafeWebhookUrlError
    );
    await expect(assertSafeWebhookUrl("https://hook.example/x", mixedResolver)).rejects.toThrow(
      UnsafeWebhookUrlError
    );
    await expect(resolveSafeWebhookUrl("https://hook.example/x", publicResolver)).resolves.toEqual({
      hostname: "hook.example",
      addresses: [{ address: "93.184.216.34", family: 4 }],
    });
  });

  it("rejects an unresolvable hostname because its destination cannot be verified", async () => {
    await expect(
      assertSafeWebhookUrl("https://this-host-does-not-exist.invalid/hook", async () => {
        throw new Error("DNS lookup failed");
      })
    ).rejects.toThrow(UnsafeWebhookUrlError);
  });

  it("rejects a hostname when DNS resolution exceeds its deadline", async () => {
    const hangingResolver = () => new Promise<never>(() => {});

    await expect(
      assertSafeWebhookUrl("https://hook.example/x", hangingResolver, 5)
    ).rejects.toThrow("DNS lookup timed out");
  });

  it("rejects empty DNS answers", async () => {
    await expect(assertSafeWebhookUrl("https://hook.example/x", async () => []))
      .rejects.toThrow(UnsafeWebhookUrlError);
  });

  it("rejects DNS answers whose family disagrees with their address", async () => {
    await expect(assertSafeWebhookUrl("https://hook.example/x", async () => [
      { address: "93.184.216.34", family: 6 },
    ])).rejects.toThrow(UnsafeWebhookUrlError);
  });

  it("brands the original URL after vetting its destination", async () => {
    const url = "https://hook.example/x";
    await expect(validateWebhookUrl(url, async () => [
      { address: "93.184.216.34", family: 4 },
    ])).resolves.toBe(url);
  });
});

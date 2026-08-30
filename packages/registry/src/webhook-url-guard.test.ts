/**
 * Webhook URL guard — pure, no database or network. Covers the SSRF-relevant
 * cases: scheme enforcement and IP-literal loopback/private/link-local
 * blocking plus injected hostname resolution, including mixed answers.
 */

import { describe, it, expect } from "vitest";
import {
  assertSafeWebhookUrl,
  resolveSafeWebhookUrl,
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

  it("rejects hexadecimal IPv4-mapped IPv6 literals that embed a private address", async () => {
    await expect(assertSafeWebhookUrl("https://[::ffff:a00:1]/hook")).rejects.toThrow(
      UnsafeWebhookUrlError
    );
  });

  it("allows a public IP literal over https", async () => {
    await expect(assertSafeWebhookUrl("https://93.184.216.34/hook")).resolves.toBeUndefined();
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
      assertSafeWebhookUrl("https://this-host-does-not-exist.invalid/hook")
    ).rejects.toThrow(UnsafeWebhookUrlError);
  });

  it("rejects a hostname when DNS resolution exceeds its deadline", async () => {
    const hangingResolver = () => new Promise<never>(() => {});

    await expect(
      assertSafeWebhookUrl("https://hook.example/x", hangingResolver, 5)
    ).rejects.toThrow("DNS lookup timed out");
  });
});

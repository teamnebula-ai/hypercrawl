/**
 * Webhook URL guard — pure, no database or network. Covers the SSRF-relevant
 * cases: scheme enforcement and IP-literal loopback/private/link-local
 * blocking. Hostname resolution (the DNS-rebind case) is exercised
 * indirectly by WebhookStore/WebhookWorker tests against real hostnames.
 */

import { describe, it, expect } from "vitest";
import { assertSafeWebhookUrl, UnsafeWebhookUrlError } from "./webhook-url-guard.js";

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

  it("rejects an unresolvable hostname because its destination cannot be verified", async () => {
    await expect(
      assertSafeWebhookUrl("https://this-host-does-not-exist.invalid/hook")
    ).rejects.toThrow(UnsafeWebhookUrlError);
  });
});

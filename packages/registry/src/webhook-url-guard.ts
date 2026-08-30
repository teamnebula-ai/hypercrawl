/**
 * Webhook URL guard — SSRF protection for tenant-supplied webhook URLs.
 * Rejects non-https schemes and resolves the hostname to block
 * loopback/private/link-local/unspecified targets, so a tenant can't point a
 * webhook at the box's own internal network. Applied both before a webhook
 * row is inserted and again at delivery time, since DNS can rebind between
 * creation and delivery. Unresolvable hostnames fail closed because the guard
 * cannot verify their destination.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class UnsafeWebhookUrlError extends Error {}

function isDisallowedIPv4(ip: string): boolean {
  const octets = ip.split(".").map(Number);
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 — unspecified/"this network"
  if (a === 10) return true; // RFC1918
  if (a === 127) return true; // loopback
  if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true; // shared CGNAT
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && b !== undefined && b >= 18 && b <= 19) return true; // benchmark network
  if (a !== undefined && a >= 224) return true; // multicast and reserved
  return false;
}

function isDisallowedIPv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::" || lower === "::1") return true; // unspecified / loopback
  if (lower.startsWith("fe80:")) return true; // link-local
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // unique local (fc00::/7)
  if (lower.startsWith("ff")) return true; // multicast
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped && isIP(mapped[1]!) === 4) return isDisallowedIPv4(mapped[1]!);
  const mappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const high = Number.parseInt(mappedHex[1]!, 16);
    const low = Number.parseInt(mappedHex[2]!, 16);
    return isDisallowedIPv4(
      `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
    );
  }
  return false;
}

function isDisallowedAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isDisallowedIPv4(ip);
  if (version === 6) return isDisallowedIPv6(ip);
  return true; // not a recognizable literal — treat conservatively
}

/** Reject a webhook url that isn't https, or that targets a private/loopback/link-local address. */
export async function assertSafeWebhookUrl(url: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new UnsafeWebhookUrlError(`invalid webhook url '${url}'`);
  }
  if (parsed.protocol !== "https:") {
    throw new UnsafeWebhookUrlError(`webhook url must use https: '${url}'`);
  }

  // URL.hostname keeps the brackets around an IPv6 literal (e.g. "[::1]");
  // net.isIP requires them stripped.
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname)) {
    if (isDisallowedAddress(hostname)) {
      throw new UnsafeWebhookUrlError(`webhook url targets a disallowed address: '${url}'`);
    }
    return;
  }

  let addresses: string[];
  try {
    addresses = (await lookup(hostname, { all: true })).map((a) => a.address);
  } catch (error) {
    throw new UnsafeWebhookUrlError(
      `webhook hostname could not be resolved: '${hostname}'`,
      { cause: error }
    );
  }
  if (addresses.some(isDisallowedAddress)) {
    throw new UnsafeWebhookUrlError(`webhook url resolves to a disallowed address: '${url}'`);
  }
}

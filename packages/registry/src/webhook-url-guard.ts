import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class UnsafeWebhookUrlError extends Error {}

export interface WebhookDnsAddress {
  address: string;
  family: number;
}

export type WebhookDnsResolver = (
  hostname: string,
  options: { all: true }
) => Promise<WebhookDnsAddress[]>;

const defaultResolver: WebhookDnsResolver = (hostname, options) => lookup(hostname, options);

function isDisallowedIPv4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b !== undefined && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function mappedIPv4(ip: string): string | undefined {
  const suffix = ip.toLowerCase().match(/^::ffff:(.+)$/)?.[1];
  if (!suffix) return undefined;
  if (isIP(suffix) === 4) return suffix;
  const [high, low] = suffix.split(":");
  if (!high || !low) return undefined;
  const value = Number.parseInt(high, 16) * 0x10000 + Number.parseInt(low, 16);
  if (!Number.isFinite(value)) return undefined;
  return [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join(".");
}

function isDisallowedIPv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  const mapped = mappedIPv4(lower);
  return (
    lower === "::" ||
    lower === "::1" ||
    lower.startsWith("fe80:") ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    (mapped !== undefined && isDisallowedIPv4(mapped))
  );
}

function isDisallowedAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isDisallowedIPv4(ip);
  if (version === 6) return isDisallowedIPv6(ip);
  return true;
}

/** Require HTTPS and public DNS for a tenant-controlled webhook target. */
export async function assertSafeWebhookUrl(
  url: string,
  resolve: WebhookDnsResolver = defaultResolver
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new UnsafeWebhookUrlError("invalid webhook URL");
  }
  if (parsed.protocol !== "https:") {
    throw new UnsafeWebhookUrlError("webhook URL must use HTTPS");
  }
  if (parsed.username || parsed.password) {
    throw new UnsafeWebhookUrlError("webhook URL must not contain credentials");
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname)) {
    if (isDisallowedAddress(hostname)) {
      throw new UnsafeWebhookUrlError("webhook URL targets a private address");
    }
    return;
  }

  let addresses: WebhookDnsAddress[];
  try {
    addresses = await resolve(hostname, { all: true });
  } catch {
    throw new UnsafeWebhookUrlError("webhook hostname did not resolve");
  }
  if (addresses.length === 0 || addresses.some(({ address }) => isDisallowedAddress(address))) {
    throw new UnsafeWebhookUrlError("webhook hostname did not resolve only to public addresses");
  }
}

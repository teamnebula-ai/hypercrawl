/**
 * Guard tenant-supplied webhook URLs against internal network destinations.
 * Require HTTPS and vet all DNS answers. Call this before storing a webhook
 * and before delivery because DNS can change between those operations.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class UnsafeWebhookUrlError extends Error {}

export interface ResolvedWebhookAddress {
  address: string;
  family: 4 | 6;
}

export interface ResolvedWebhookTarget {
  hostname: string;
  addresses: ResolvedWebhookAddress[];
}

declare const validatedWebhookUrlBrand: unique symbol;
export type ValidatedWebhookUrl = string & {
  readonly [validatedWebhookUrlBrand]: true;
};

export type WebhookResolver = (hostname: string) => Promise<ResolvedWebhookAddress[]>;

const DEFAULT_DNS_TIMEOUT_MS = 10_000;

const defaultResolver: WebhookResolver = async (hostname) =>
  (await lookup(hostname, { all: true })).map(({ address, family }) => ({
    address,
    family: family as 4 | 6,
  }));

async function resolveWithDeadline(
  resolver: WebhookResolver,
  hostname: string,
  timeoutMs: number
): Promise<ResolvedWebhookAddress[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      resolver(hostname),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`DNS lookup timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isDisallowedIPv4(ip: string): boolean {
  const octets = ip.split(".").map(Number);
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8: unspecified/"this network"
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
  // DNS can return expanded or dotted mapped forms; URL parsing canonicalizes
  // both to the same IPv6 representation used for submitted IP literals.
  let lower: string;
  try {
    lower = new URL(`https://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return true;
  }
  if (lower === "::" || lower === "::1") return true; // unspecified / loopback
  const firstHextet = Number.parseInt(lower.split(":", 1)[0] || "0", 16);
  if ((firstHextet & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((firstHextet & 0xffc0) === 0xfec0) return true; // site-local fec0::/10
  if ((firstHextet & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((firstHextet & 0xff00) === 0xff00) return true; // multicast ff00::/8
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
  return true; // Reject unrecognizable address literals.
}

/** Require HTTPS and reject internal or unresolved webhook destinations. */
export async function resolveSafeWebhookUrl(
  url: string,
  resolver: WebhookResolver = defaultResolver,
  timeoutMs = DEFAULT_DNS_TIMEOUT_MS
): Promise<ResolvedWebhookTarget> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new UnsafeWebhookUrlError(`invalid webhook url '${url}'`);
  }
  if (parsed.username || parsed.password) {
    throw new UnsafeWebhookUrlError("webhook URL userinfo is not supported");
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
    return { hostname, addresses: [{ address: hostname, family: isIP(hostname) as 4 | 6 }] };
  }

  let addresses: ResolvedWebhookAddress[];
  try {
    addresses = await resolveWithDeadline(resolver, hostname, timeoutMs);
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new UnsafeWebhookUrlError(
      `webhook hostname could not be resolved: '${hostname}'${detail}`,
      { cause: error }
    );
  }
  if (addresses.length === 0 || addresses.some(({ address, family }) =>
    isIP(address) !== family || isDisallowedAddress(address)
  )) {
    throw new UnsafeWebhookUrlError(`webhook url resolves to a disallowed address: '${url}'`);
  }
  return { hostname, addresses };
}

/** Validate a destination without returning its resolved addresses. */
export async function assertSafeWebhookUrl(
  url: string,
  resolver: WebhookResolver = defaultResolver,
  timeoutMs = DEFAULT_DNS_TIMEOUT_MS
): Promise<void> {
  await resolveSafeWebhookUrl(url, resolver, timeoutMs);
}

/** Validate a URL and brand the value accepted by the raw insert seam. */
export async function validateWebhookUrl(
  url: string,
  resolver: WebhookResolver = defaultResolver,
  timeoutMs = DEFAULT_DNS_TIMEOUT_MS,
): Promise<ValidatedWebhookUrl> {
  await assertSafeWebhookUrl(url, resolver, timeoutMs);
  return url as ValidatedWebhookUrl;
}

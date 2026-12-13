/**
 * Guard tenant-supplied webhook URLs against internal network destinations.
 * Require HTTPS and vet all DNS answers. Call this before storing a webhook
 * and before delivery because DNS can change between those operations.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { classifyAddress } from "@hypercrawl/core/egress";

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

/**
 * One egress policy for every outbound path (core/src/egress.ts): loopback, RFC1918,
 * CGNAT, link-local/metadata, 192.0.0.0/24, benchmarking, documentation, multicast,
 * ULA, and IPv6 forms embedding a private IPv4 (mapped, NAT64, 6to4) are refused.
 * Tenant webhooks never honour the HYPERCRAWL_ALLOW_PRIVATE_NETWORK escape hatch.
 */
function isDisallowedAddress(ip: string): boolean {
  return classifyAddress(ip) !== null;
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
    throw new UnsafeWebhookUrlError("invalid webhook URL");
  }
  if (parsed.username || parsed.password) {
    throw new UnsafeWebhookUrlError("webhook URL userinfo is not supported");
  }
  if (parsed.protocol !== "https:") {
    throw new UnsafeWebhookUrlError("webhook URL must use HTTPS");
  }

  // URL.hostname keeps the brackets around an IPv6 literal (e.g. "[::1]");
  // net.isIP requires them stripped.
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname)) {
    if (isDisallowedAddress(hostname)) {
      throw new UnsafeWebhookUrlError("webhook URL targets a disallowed address");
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
    throw new UnsafeWebhookUrlError("webhook URL resolves to a disallowed address");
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

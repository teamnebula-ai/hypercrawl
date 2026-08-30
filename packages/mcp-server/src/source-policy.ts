import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

type LookupAddress = { address: string; family: number };
type LookupAll = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<LookupAddress[]>;

const blockedAddresses = new BlockList();

for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) {
  blockedAddresses.addSubnet(network, prefix, "ipv4");
}

for (const [network, prefix] of [
  ["::", 128], ["::1", 128], ["100::", 64],
  ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) {
  blockedAddresses.addSubnet(network, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) return isPublicAddress(mapped[1]!);
  const family = isIP(address);
  if (family === 4) return !blockedAddresses.check(address, "ipv4");
  if (family === 6) return !blockedAddresses.check(address, "ipv6");
  return false;
}

/** Resolve a source immediately before acquisition and reject non-public targets. */
export async function validatePublicSourceUrl(
  value: string,
  lookup: LookupAll = dnsLookup,
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return false;
  if (isIP(hostname)) return isPublicAddress(hostname);

  try {
    const addresses = await lookup(hostname, { all: true, verbatim: true });
    return addresses.length > 0 && addresses.every(({ address }) => isPublicAddress(address));
  } catch {
    return false;
  }
}

/** Follow redirects manually and validate every destination before acquisition. */
export async function resolvePublicSourceUrl(
  value: string,
  lookup: LookupAll = dnsLookup,
  fetchImpl: typeof fetch = globalThis.fetch,
  maxRedirects = 5,
): Promise<string | null> {
  let current = value;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!(await validatePublicSourceUrl(current, lookup))) return null;
    let response: Response;
    try {
      response = await fetchImpl(current, { method: "HEAD", redirect: "manual" });
    } catch {
      return null;
    }
    if (response.status < 300 || response.status >= 400) return new URL(current).href;
    const location = response.headers.get("location");
    if (!location || hop === maxRedirects) return null;
    try {
      current = new URL(location, current).href;
    } catch {
      return null;
    }
  }
  return null;
}

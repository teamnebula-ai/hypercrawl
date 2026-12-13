import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { isPublicAddress as isEgressPublicAddress } from "@hypercrawl/core/egress";

type LookupAddress = { address: string; family: number };
type LookupAll = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<LookupAddress[]>;

export interface PublicSourceResponse {
  url: string;
  status: number;
  contentType: string | null;
  body: string;
}

interface PinnedResponse {
  status: number;
  location: string | null;
  contentType: string | null;
  body: string;
}

type RequestPinned = (
  url: URL,
  address: LookupAddress,
  opts: { timeoutMs: number; maxBodyBytes: number; signal?: AbortSignal },
) => Promise<PinnedResponse>;

/** The shared egress classifier (core/src/egress.ts); anonymous sources never use the escape hatch. */
export function isPublicAddress(address: string): boolean {
  return isEgressPublicAddress(address);
}

async function publicAddresses(value: string, lookup: LookupAll): Promise<LookupAddress[] | null> {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return null;
  if (isIP(hostname)) {
    return isPublicAddress(hostname)
      ? [{ address: hostname, family: isIP(hostname) }]
      : null;
  }
  try {
    const addresses = await lookup(hostname, { all: true, verbatim: true });
    return addresses.length > 0 && addresses.every(({ address }) => isPublicAddress(address))
      ? addresses
      : null;
  } catch {
    return null;
  }
}

export const requestPinned: RequestPinned = (url, pinned, opts) =>
  new Promise((resolve, reject) => {
    let settled = false;
    const rejectOnce = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(url, {
      method: "GET",
      headers: { accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.1", "accept-encoding": "identity" },
      lookup: (_hostname, options, callback) => {
        if (options.all) {
          callback(null, [pinned]);
          return;
        }
        callback(null, pinned.address, pinned.family);
      },
      signal: opts.signal
        ? AbortSignal.any([AbortSignal.timeout(opts.timeoutMs), opts.signal])
        : AbortSignal.timeout(opts.timeoutMs),
    }, (res) => {
      const status = res.statusCode ?? 0;
      const location = typeof res.headers.location === "string" ? res.headers.location : null;
      const contentType = typeof res.headers["content-type"] === "string"
        ? res.headers["content-type"]
        : null;
      if (status >= 300 && status < 400) {
        settled = true;
        resolve({ status, location, contentType, body: "" });
        res.destroy();
        req.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > opts.maxBodyBytes) {
          rejectOnce(new Error("public source response exceeds size limit"));
          res.destroy();
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on("error", rejectOnce);
      res.on("end", () => {
        if (settled) return;
        settled = true;
        resolve({
          status,
          location,
          contentType,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", rejectOnce);
    req.end();
  });

/** Settle cancellation even when DNS or an injected transport cannot cancel its own work. */
function abortable<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const finish = (callback: () => void): void => {
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = (): void => finish(() => reject(signal.reason));
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return task(); }).then(
      value => finish(() => resolve(value)), error => finish(() => reject(error)),
    );
  });
}

/**
 * Fetch one public document through a DNS-pinned transport. Validation and the
 * request share the same resolved address, so DNS rebinding cannot swap in a
 * private target between the policy check and the connection. Every redirect
 * repeats that validation and pinning before its GET.
 */
export async function fetchPublicSource(
  value: string,
  lookup: LookupAll = dnsLookup,
  requestImpl: RequestPinned = requestPinned,
  opts: {
    maxRedirects?: number;
    timeoutMs?: number;
    maxBodyBytes?: number;
    signal?: AbortSignal;
  } = {},
): Promise<PublicSourceResponse | null> {
  const maxRedirects = opts.maxRedirects ?? 5;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxBodyBytes = opts.maxBodyBytes ?? 5_000_000;
  if (!Number.isSafeInteger(maxRedirects) || maxRedirects < 0 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647 ||
      !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) return null;
  const deadline = new AbortController();
  const signal = opts.signal ? AbortSignal.any([deadline.signal, opts.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(new Error("public source deadline exceeded")), timeoutMs);
  const expiresAt = performance.now() + timeoutMs;
  let current = value;
  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const addresses = await abortable(() => publicAddresses(current, lookup), signal);
      signal.throwIfAborted();
      if (!addresses) return null;
      const remainingMs = Math.ceil(expiresAt - performance.now());
      if (remainingMs <= 0) return null;
      const response = await abortable(() => requestImpl(new URL(current), addresses[0]!, {
        timeoutMs: Math.min(timeoutMs, remainingMs), maxBodyBytes, signal,
      }), signal);
      signal.throwIfAborted();
      if (response.status >= 300 && response.status < 400) {
        if (!response.location || hop === maxRedirects) return null;
        current = new URL(response.location, current).href;
        continue;
      }
      return { url: new URL(current).href, status: response.status, contentType: response.contentType, body: response.body };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

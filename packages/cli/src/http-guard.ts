import type { IncomingMessage } from "node:http";

/**
 * Host / Origin / Content-Type checks for the HTTP transport.
 *
 * DNS rebinding: a web page on attacker.example can re-point its own name at
 * 127.0.0.1 and talk to a server bound to loopback. The browser then sends
 * `Host: attacker.example`, so refusing any Host not on an allowlist stops it.
 *
 * Cross-site requests: a page on any origin can POST to http://127.0.0.1:<port>
 * (with HYPERCRAWL_AUTH_DISABLED=1 the loopback peer is trusted). Browsers always
 * send `Origin` on such requests, so refusing Origins not on the allowlist stops
 * it, and requiring `application/json` keeps form/text "simple requests" (which
 * skip the CORS preflight) from reaching JSON routes.
 */

export interface HostGuardConfig {
  /** Lower-cased hostnames (no port, no brackets). Empty set with `any` true disables. */
  hosts: Set<string>;
  /** HYPERCRAWL_ALLOWED_HOSTS=* : explicit opt-out of the Host check. */
  any: boolean;
  /** HYPERCRAWL_EXTENSION_IDS. Empty: any extension that presents a key. */
  extensionIds: Set<string>;
  /** HYPERCRAWL_AUTH_DISABLED=1: no key is checked, so only a listed extension gets in. */
  authDisabled: boolean;
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"];

function bareHost(value: string): string {
  return value.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

/** Hostname of a Host header value ("example.com:8080", "[::1]:3000"). Null when malformed. */
export function hostHeaderName(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(`http://${value.trim()}`);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    return bareHost(url.hostname);
  } catch {
    return null;
  }
}

/**
 * Allowed Host names: loopback names, the specific bind host (when not a wildcard),
 * the host of HYPERCRAWL_PUBLIC_URL, and HYPERCRAWL_ALLOWED_HOSTS (comma-separated
 * host names or URLs; `*` disables the check).
 */
export function loadHostGuardConfig(env: NodeJS.ProcessEnv, bindHost?: string): HostGuardConfig {
  const hosts = new Set(LOOPBACK_HOSTS);
  let any = false;
  if (bindHost) {
    const b = bareHost(bindHost);
    if (b && b !== "0.0.0.0" && b !== "::") hosts.add(b);
  }
  const publicUrl = env.HYPERCRAWL_PUBLIC_URL?.trim();
  if (publicUrl) {
    try { hosts.add(bareHost(new URL(publicUrl).hostname)); } catch { /* oauth config reports it */ }
  }
  for (const raw of (env.HYPERCRAWL_ALLOWED_HOSTS ?? "").split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry === "*") { any = true; continue; }
    try {
      hosts.add(bareHost(entry.includes("://") ? new URL(entry).hostname : (hostHeaderName(entry) ?? entry)));
    } catch {
      hosts.add(bareHost(entry));
    }
  }
  const extensionIds = new Set((env.HYPERCRAWL_EXTENSION_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean));
  return { hosts, any, extensionIds, authDisabled: env.HYPERCRAWL_AUTH_DISABLED === "1" };
}

/** True when the request's Host header names an allowed host. */
export function hostAllowed(req: Pick<IncomingMessage, "headers">, cfg: HostGuardConfig): boolean {
  if (cfg.any) return true;
  const name = hostHeaderName(req.headers.host);
  return name !== null && cfg.hosts.has(name);
}

/**
 * The Collector extension saving a login or a page's rows. Chrome sets this origin itself, so a
 * web page cannot claim it. Only the key-authenticated /v1/ API is open to it. The id is not
 * fixed, because an unpacked extension's id depends on the folder it was loaded from.
 */
function collectorAllowed(req: Pick<IncomingMessage, "headers" | "url">, cfg: HostGuardConfig): boolean {
  const id = /^chrome-extension:\/\/([a-p]{32})$/.exec(req.headers.origin ?? "")?.[1];
  if (!id || !(req.url ?? "").startsWith("/v1/")) return false;
  if (cfg.extensionIds.size > 0) return cfg.extensionIds.has(id);
  return !cfg.authDisabled && /^Bearer \S+$/i.test(req.headers.authorization ?? "");
}

/**
 * True when the request carries no Origin (non-browser client), an Origin whose host is
 * allowed, or the Collector extension's. `Origin: null` (sandboxed frames, file://) is refused.
 */
export function originAllowed(req: Pick<IncomingMessage, "headers" | "url">, cfg: HostGuardConfig): boolean {
  const origin = req.headers.origin;
  if (origin === undefined || collectorAllowed(req, cfg)) return true;
  if (cfg.any) {
    // With the Host check off, still require same-origin browser requests.
    const host = hostHeaderName(req.headers.host);
    try { return host !== null && bareHost(new URL(origin).hostname) === host; } catch { return false; }
  }
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return cfg.hosts.has(bareHost(url.hostname));
  } catch {
    return false;
  }
}

/** application/json or application/*+json, parameters allowed. */
export function isJsonContentType(value: string | string[] | undefined): boolean {
  const v = (Array.isArray(value) ? value[0] : value)?.split(";")[0]?.trim().toLowerCase() ?? "";
  return v === "application/json" || /^application\/[a-z0-9.+-]+\+json$/.test(v);
}

/** Health probes stay reachable by any Host (load balancers probe by IP). */
export function isHealthProbe(req: Pick<IncomingMessage, "method" | "url">): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const path = (req.url ?? "").split("?")[0];
  return path === "/healthz" || path === "/health" || path === "/v1/healthz" || path === "/v1/health";
}

/**
 * One structured log line per page (or plain HTTP fetch) sent through IPRoyal, so
 * metered bandwidth can be added up per workload. Every line starts with
 * `[hypercrawl:proxy-bytes]` and carries who asked (tenant, tool), which feature
 * used the exit, why, the host, and the bytes.
 *
 * What the numbers cover:
 *  - `measured: "cdp"`: bytesDown is Chrome's encodedDataLength for every request
 *    the page's main target made (HTTP headers and compressed bodies, redirects
 *    included). It misses TLS framing and CONNECT overhead, and traffic from
 *    service workers or out-of-process iframes, so IPRoyal's own count runs a little
 *    higher.
 *  - `measured: "body_estimate"`: a plain fetch; bytesDown is the body length only.
 *  - `measured: "none"`: no CDP (a non-Chromium page). The line still records the
 *    workload, so a page count exists even without bytes.
 *  bytesUpEstimate is always an estimate: URL + request headers + post body.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { isIpRoyalProxy } from "./iproyal-hosts.js";

export interface ProxyWorkload {
  tenant?: string;
  /** MCP tool, REST path or run kind that started the work. */
  tool?: string;
  /** What inside HyperCrawl used the exit: residential_rung, native_capture, robots, browser_session... */
  feature?: string;
  /** Which proxy door: residential, pinned, pool. */
  route?: string;
  /** Why IPRoyal was used: jev_protected, required_social_host, no_other_tier, jev_unavailable... */
  reason?: string;
}

export interface ProxyUsageLine extends ProxyWorkload {
  event: "proxy_bytes";
  at: string;
  host: string;
  bytesDown: number;
  bytesUpEstimate: number;
  requests: number;
  measured: "cdp" | "body_estimate" | "none";
  ms?: number;
}

const store = new AsyncLocalStorage<ProxyWorkload>();

/** Run fn with these workload fields layered over the current ones. */
export function runWithProxyWorkload<T>(workload: ProxyWorkload, fn: () => T): T {
  const merged: ProxyWorkload = { ...store.getStore() };
  for (const [k, v] of Object.entries(workload)) if (v !== undefined) merged[k as keyof ProxyWorkload] = v;
  return store.run(merged, fn);
}

function definedOnly(w: ProxyWorkload): ProxyWorkload {
  return Object.fromEntries(Object.entries(w).filter(([, v]) => v !== undefined)) as ProxyWorkload;
}

/** A copy of the current workload. */
export function currentProxyWorkload(): ProxyWorkload {
  return { ...store.getStore() };
}

/**
 * Record why the current fetch is spending IPRoyal. Callers set it inside their own
 * runWithProxyWorkload scope, so concurrent fetches never see each other's reason.
 */
export function setProxyReason(reason: string): void {
  const current = store.getStore();
  if (current) current.reason = reason;
}

const defaultLog = (line: ProxyUsageLine) => console.error(`[hypercrawl:proxy-bytes] ${JSON.stringify(line)}`);

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

interface CdpSession {
  send: (method: string, params?: unknown) => Promise<unknown>;
  on: (event: string, listener: (e: never) => void) => void;
  detach?: () => Promise<void>;
}

async function openCdp(page: unknown): Promise<CdpSession | undefined> {
  const p = page as {
    createCDPSession?: () => Promise<CdpSession>;
    context?: () => { newCDPSession?: (page: unknown) => Promise<CdpSession> };
  };
  if (typeof p.createCDPSession === "function") return p.createCDPSession();
  const context = typeof p.context === "function" ? p.context() : undefined;
  if (typeof context?.newCDPSession === "function") return context.newCDPSession(page);
  return undefined;
}

interface NetRequest { url?: string; headers?: Record<string, unknown>; postData?: string }

/**
 * Start counting a page opened through `proxyUrl`. Returns a finish function that
 * logs one line and releases the CDP session; calling it again does nothing. A page
 * that is not on IPRoyal gets a no-op. Metering never fails the page.
 */
export async function meterProxiedPage(
  page: unknown,
  opts: {
    proxyUrl: string | undefined;
    url: string;
    env?: NodeJS.ProcessEnv;
    log?: (line: ProxyUsageLine) => void;
    /** Fields to use where the caller's workload has none (feature, route). */
    defaults?: ProxyWorkload;
  },
): Promise<() => Promise<void>> {
  if (!isIpRoyalProxy(opts.proxyUrl, opts.env ?? process.env)) return async () => {};
  const workload = { ...opts.defaults, ...definedOnly(currentProxyWorkload()) };
  const log = opts.log ?? defaultLog;
  const started = Date.now();
  // Per request id: bytes of the hop in flight. Finished hops move into `done`.
  const open = new Map<string, number>();
  const seen = new Set<string>();
  // Chrome reuses one request id across redirect hops, so count hops, not ids.
  let requests = 0;
  let done = 0;
  let up = 0;
  let session: CdpSession | undefined;
  // A drivable page is metered before it navigates: name it after its first request.
  let firstUrl = opts.url;
  try {
    session = await openCdp(page);
    if (session) {
      session.on("Network.requestWillBeSent", ((e: { requestId: string; request?: NetRequest; redirectResponse?: { encodedDataLength?: number } }) => {
        seen.add(e.requestId);
        requests += 1;
        if (!firstUrl && e.request?.url) firstUrl = e.request.url;
        if (e.redirectResponse) {
          // The earlier hop of this id ends here, with no loadingFinished of its own.
          done += Math.max(open.get(e.requestId) ?? 0, e.redirectResponse.encodedDataLength ?? 0);
          open.delete(e.requestId);
        }
        const r = e.request ?? {};
        up += (r.url?.length ?? 0) + JSON.stringify(r.headers ?? {}).length + (r.postData?.length ?? 0);
      }) as (e: never) => void);
      session.on("Network.dataReceived", ((e: { requestId: string; encodedDataLength?: number }) => {
        open.set(e.requestId, (open.get(e.requestId) ?? 0) + (e.encodedDataLength ?? 0));
      }) as (e: never) => void);
      session.on("Network.loadingFinished", ((e: { requestId: string; encodedDataLength?: number }) => {
        if (!seen.has(e.requestId)) {
          seen.add(e.requestId);
          requests += 1;
        }
        done += Math.max(open.get(e.requestId) ?? 0, e.encodedDataLength ?? 0);
        open.delete(e.requestId);
      }) as (e: never) => void);
      await session.send("Network.enable");
    }
  } catch (err) {
    // Host only: a full URL can carry a signed query or token.
    console.warn(`[hypercrawl] could not meter proxy bytes for ${hostOf(opts.url) || "a page"}: ${err instanceof Error ? err.message : String(err)}`);
    session = undefined;
  }
  let finished = false;
  return async () => {
    if (finished) return;
    finished = true;
    // Requests cut off mid-download still cost the bytes already received.
    const bytesDown = done + [...open.values()].reduce((a, b) => a + b, 0);
    log({
      event: "proxy_bytes",
      at: new Date().toISOString(),
      ...workload,
      host: hostOf(firstUrl),
      bytesDown,
      bytesUpEstimate: up,
      requests,
      measured: session ? "cdp" : "none",
      ms: Date.now() - started,
    });
    await session?.detach?.().catch(() => {});
  };
}

/** Log a plain HTTP fetch through IPRoyal (robots.txt). Only the body is counted. */
export function logProxyBodyUsage(opts: {
  proxyUrl: string | undefined;
  url: string;
  body: string | null;
  /** Byte count when the body is binary (documents); wins over `body`. */
  bytes?: number;
  env?: NodeJS.ProcessEnv;
  log?: (line: ProxyUsageLine) => void;
}): void {
  if (!isIpRoyalProxy(opts.proxyUrl, opts.env ?? process.env)) return;
  (opts.log ?? defaultLog)({
    event: "proxy_bytes",
    at: new Date().toISOString(),
    ...currentProxyWorkload(),
    host: hostOf(opts.url),
    bytesDown: opts.bytes ?? (opts.body === null ? 0 : Buffer.byteLength(opts.body)),
    bytesUpEstimate: opts.url.length,
    requests: 1,
    measured: "body_estimate",
  });
}

/** Pull a proxy_bytes line out of any log text (journalctl, Cloud Logging). */
export function parseProxyUsageLine(text: string): ProxyUsageLine | undefined {
  const i = text.indexOf("[hypercrawl:proxy-bytes] ");
  if (i < 0) return undefined;
  try {
    const line = JSON.parse(text.slice(i + "[hypercrawl:proxy-bytes] ".length).trim()) as ProxyUsageLine;
    return line.event === "proxy_bytes" && typeof line.bytesDown === "number" ? line : undefined;
  } catch {
    return undefined;
  }
}

export interface ProxyUsageRow {
  day: string;
  tenant: string;
  tool: string;
  feature: string;
  bytesDown: number;
  bytesUpEstimate: number;
  pages: number;
  /** Lines with no byte count (measured: "none"): their bytes are missing from the total. */
  unmeasured: number;
}

/** Sum lines per UTC day and workload (tenant + tool + feature), largest first. */
export function rollupProxyUsage(lines: ProxyUsageLine[]): ProxyUsageRow[] {
  const rows = new Map<string, ProxyUsageRow>();
  for (const l of lines) {
    const day = (l.at ?? "").slice(0, 10) || "unknown";
    const tenant = l.tenant ?? "-";
    const tool = l.tool ?? "-";
    const feature = l.feature ?? "-";
    const key = JSON.stringify([day, tenant, tool, feature]);
    const row = rows.get(key) ?? { day, tenant, tool, feature, bytesDown: 0, bytesUpEstimate: 0, pages: 0, unmeasured: 0 };
    row.bytesDown += l.bytesDown;
    row.bytesUpEstimate += l.bytesUpEstimate ?? 0;
    row.pages += 1;
    if (l.measured === "none") row.unmeasured += 1;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.bytesDown - a.bytesDown);
}

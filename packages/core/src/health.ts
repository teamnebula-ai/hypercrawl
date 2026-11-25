/**
 * @hypercrawl/core — health.ts
 *
 * The readiness model: per-subsystem status, and the two ways a subsystem can be
 * known to be broken.
 *
 * WHY THIS EXISTS. Until now `/v1/health` answered a hardcoded `{ok:true}`. It
 * proved the process had a listening socket and nothing else, so it could not
 * fail while the product was down — and on 2026-09-10 it did exactly that: the
 * egress proxy pool had been rejecting every CONNECT with a 407 for an unknown
 * length of time, every browser navigation was hanging to its 30s timeout, and
 * `/v1/search`, `/v1/crawl` and `/v1/acquire` were all dead. The probe was green
 * the whole time, so a research fan-out spent its entire budget before anyone
 * noticed. A liveness probe that cannot fail when the product is broken is worse
 * than no probe: it actively launders a failure into a green light.
 *
 * Two kinds of check, because the subsystems differ in what they cost to test:
 *
 *   ACTIVE  — cheap enough to exercise on demand (a proxy CONNECT or node
 *             configuration read). These prove liveness, not search readiness.
 *   PASSIVE — too expensive to exercise on a probe (a real browser crawl costs
 *             seconds and paid proxy bandwidth). Instead the data path records
 *             the outcome of the REAL traffic it already serves, and health
 *             reports that. "Every search in the last ten minutes failed" is a
 *             stronger signal than any synthetic probe, and it is free.
 *
 * Everything here is pure except {@link probeProxyEgress}, whose one socket is
 * behind an injectable seam so the decision table is unit-tested without a
 * network.
 */

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { envProxyPoolUrls, withProxySession } from "./proxy.js";

/**
 * How a subsystem is doing.
 *
 * `unconfigured` and `unknown` are deliberately distinct from `ok`: the first is
 * an operator choice (no proxy is set, so none can be broken), the second is an
 * absence of evidence (nothing has exercised this path recently). Collapsing
 * either into `ok` is how the old probe lied; collapsing either into `down`
 * would page someone for an idle server.
 */
export type HealthStatus = "ok" | "degraded" | "down" | "unconfigured" | "unknown";

export interface SubsystemHealth {
  status: HealthStatus;
  /** One line a human can act on. NEVER carries credentials — hosts only. */
  detail?: string;
  /** Duration of the probe, when one ran. */
  latencyMs?: number;
  /** Epoch ms the underlying fact was observed. */
  checkedAt?: number;
}

export interface HealthReport {
  /** False when a CRITICAL subsystem is down. This is the field a monitor reads. */
  ok: boolean;
  status: HealthStatus;
  checks: Record<string, SubsystemHealth>;
  version?: string;
  /** Server browser profiles: total bytes, profile count and the last cleanup result. */
  profileStorage?: Record<string, unknown>;
}

/**
 * Roll per-subsystem statuses into the report's headline.
 *
 * A `down` CRITICAL subsystem is the only thing that clears `ok`. A `down`
 * non-critical one (or any `degraded`) reports `degraded` and leaves `ok` true,
 * because it names a real problem that does not stop the product answering.
 * `unconfigured`/`unknown` never fail the report on their own, but a report made
 * entirely of them says `unknown` rather than `ok` — claiming health you have not
 * observed is the original bug.
 */
export function summarizeHealth(
  checks: Record<string, SubsystemHealth>,
  critical: readonly string[] = [],
): { ok: boolean; status: HealthStatus } {
  const entries = Object.entries(checks);
  const criticalDown = entries.some(([name, c]) => c.status === "down" && critical.includes(name));
  if (criticalDown) return { ok: false, status: "down" };
  if (entries.some(([, c]) => c.status === "down" || c.status === "degraded")) {
    return { ok: true, status: "degraded" };
  }
  if (entries.length > 0 && entries.every(([, c]) => c.status === "unconfigured" || c.status === "unknown")) {
    return { ok: true, status: "unknown" };
  }
  return { ok: true, status: "ok" };
}

// ---------------------------------------------------------------------------
// Passive: what the real traffic did
// ---------------------------------------------------------------------------

interface Observation {
  at: number;
  ok: boolean;
  detail?: string;
  degraded?: boolean;
}

/** Per-path ring of recent outcomes. Bounded so a busy server cannot grow it. */
const OBSERVATIONS = new Map<string, Observation[]>();
const MAX_OBSERVATIONS = 20;

/** Default window a passive observation stays relevant for (10 minutes). */
export const DEFAULT_OBSERVATION_WINDOW_MS = 600_000;

/**
 * Record how one real data-path request went.
 *
 * Called by the handlers themselves (`search`, `crawl`, `acquire`), so health
 * reflects the traffic the product actually served rather than a synthetic
 * request that may take a different route. `detail` should be the failure reason
 * a human needs — "every engine blocked or unreachable: brave, duckduckgo, bing"
 * is the line that would have ended the 2026-09-10 outage in one read.
 */
export function recordDataPathResult(
  name: string, ok: boolean, detail?: string, now: number = Date.now(),
  opts: { degraded?: boolean } = {},
): void {
  const ring = OBSERVATIONS.get(name) ?? [];
  ring.push({ at: now, ok, ...(detail ? { detail } : {}), ...(opts.degraded ? { degraded: true } : {}) });
  if (ring.length > MAX_OBSERVATIONS) ring.splice(0, ring.length - MAX_OBSERVATIONS);
  OBSERVATIONS.set(name, ring);
}

/** Test seam: forget every recorded observation. */
export function __resetDataPathObservations(): void {
  OBSERVATIONS.clear();
}

/**
 * Summarize a data path from its recent real outcomes.
 *
 * No traffic in the window is `unknown`, NOT `ok`: an idle server has not shown
 * you anything. Every request failing is `down`; a mix is `degraded`, which is
 * the shape of a partly-blocked engine set and worth seeing before it becomes
 * total.
 */
export function dataPathHealth(
  name: string,
  opts: { windowMs?: number; now?: number } = {},
): SubsystemHealth {
  const now = opts.now ?? Date.now();
  const windowMs = opts.windowMs ?? DEFAULT_OBSERVATION_WINDOW_MS;
  const recent = (OBSERVATIONS.get(name) ?? []).filter((o) => now - o.at <= windowMs);
  if (recent.length === 0) {
    return { status: "unknown", detail: `no ${name} traffic in the last ${Math.round(windowMs / 60_000)}m` };
  }
  const failed = recent.filter((o) => !o.ok);
  const last = recent[recent.length - 1]!;
  if (failed.length === recent.length) {
    const reason = failed[failed.length - 1]!.detail;
    return {
      status: "down",
      detail: `last ${recent.length} ${name} request(s) failed${reason ? `: ${reason}` : ""}`,
      checkedAt: last.at,
    };
  }
  const impaired = recent.filter(o => !o.ok || o.degraded);
  if (impaired.length > 0) {
    return {
      status: "degraded",
      detail: `${impaired.length}/${recent.length} recent ${name} requests failed or degraded`,
      checkedAt: last.at,
    };
  }
  return { status: "ok", detail: `${recent.length} recent ${name} request(s) succeeded`, checkedAt: last.at };
}

// ---------------------------------------------------------------------------
// Active: can we still get out?
// ---------------------------------------------------------------------------

/** The one network fact the egress probe needs, injectable for tests. */
export type ProxyConnectProbe = (spec: {
  protocol: "http:" | "https:";
  host: string;
  port: number;
  username?: string;
  password?: string;
  target: string;
  timeoutMs: number;
}) => Promise<{ statusCode: number }>;

/**
 * Open a CONNECT tunnel through an HTTP(S) proxy and report the status line.
 *
 * A tunnel that opens is a 200; a rejected credential is the 407 that took the
 * whole product down. Both are cheap — no body is read and the socket is
 * destroyed immediately, so this costs the proxy account nothing measurable.
 */
const defaultConnectProbe: ProxyConnectProbe = (spec) =>
  new Promise((resolve, reject) => {
    const req = (spec.protocol === "https:" ? httpsRequest : httpRequest)({
      host: spec.host,
      port: spec.port,
      method: "CONNECT",
      path: spec.target,
      timeout: spec.timeoutMs,
      ...(spec.username !== undefined
        ? {
            headers: {
              "proxy-authorization":
                "Basic " + Buffer.from(`${spec.username}:${spec.password ?? ""}`).toString("base64"),
            },
          }
        : {}),
    });
    const done = (fn: () => void) => {
      req.destroy();
      fn();
    };
    // A tunnel that opens arrives as 'connect'; a refusal (407, 502) as 'response'.
    req.on("connect", (res, socket) => {
      socket.destroy();
      done(() => resolve({ statusCode: res.statusCode ?? 0 }));
    });
    req.on("response", (res) => done(() => resolve({ statusCode: res.statusCode ?? 0 })));
    req.on("timeout", () => done(() => reject(new Error(`timed out after ${spec.timeoutMs}ms`))));
    req.on("error", (err) => done(() => reject(err)));
    req.end();
  });

/** Where a probe tunnel is pointed. Never fetched — only CONNECTed to. */
const DEFAULT_PROBE_TARGET = "example.com:443";

/**
 * Is our egress working?
 *
 * Resolves the proxy from the environment pool when none is passed. Reads the
 * FIRST pool entry rather than `resolveProxyUrl`, which would advance the
 * round-robin cursor on every health poll and quietly change which exit real
 * traffic gets.
 *
 * The detail line carries `host:port` and never the credentials, because a
 * health endpoint is the least private thing a server has.
 */
export async function probeProxyEgress(
  proxyUrl?: string,
  opts: {
    timeoutMs?: number;
    target?: string;
    connect?: ProxyConnectProbe;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
  } = {},
): Promise<SubsystemHealth> {
  const now = opts.now ?? Date.now;
  const url = proxyUrl ?? envProxyPoolUrls(opts.env ?? process.env)[0];
  if (!url) {
    return {
      status: "unconfigured",
      detail: "no egress proxy configured (HYPERCRAWL_PROXIES / HYPERCRAWL_PROXY)",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { status: "down", detail: "configured proxy URL is unparseable" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    // SOCKS has no CONNECT status line to read, so claiming either way would be
    // a guess. Say so instead.
    return { status: "unknown", detail: `cannot probe a ${parsed.protocol.replace(":", "")} proxy` };
  }
  const where = parsed.host;
  // Probe with the credentials real traffic sends. Browsers get the
  // HYPERCRAWL_PROXY_SESSION-pinned form (parseProxyUrl); probing the raw
  // password left /v1/health green on 2026-11-25 while every session got 407.
  const raw = {
    server: `${parsed.protocol}//${parsed.host}`,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
  };
  const creds = withProxySession(raw, (opts.env ?? process.env).HYPERCRAWL_PROXY_SESSION) ?? raw;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const started = now();
  try {
    const { statusCode } = await (opts.connect ?? defaultConnectProbe)({
      protocol: parsed.protocol,
      host: parsed.hostname,
      port: Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80),
      ...(creds.username !== undefined ? { username: creds.username } : {}),
      ...(creds.password !== undefined ? { password: creds.password } : {}),
      target: opts.target ?? DEFAULT_PROBE_TARGET,
      timeoutMs,
    });
    const latencyMs = now() - started;
    if (statusCode >= 200 && statusCode < 300) {
      return { status: "ok", detail: `egress proxy ${where} tunnels`, latencyMs, checkedAt: now() };
    }
    if (statusCode === 407) {
      return {
        status: "down",
        // The exact failure that took HyperCrawl down on 2026-09-10. Naming the
        // credential explicitly is the difference between a five-minute fix and
        // a day of chasing browser timeouts.
        detail: `egress proxy ${where} rejected our credentials (407); rotate the proxy account password`,
        latencyMs,
        checkedAt: now(),
      };
    }
    return {
      status: "down",
      detail: `egress proxy ${where} refused the tunnel (HTTP ${statusCode})`,
      latencyMs,
      checkedAt: now(),
    };
  } catch (err) {
    return {
      status: "down",
      detail: `egress proxy ${where} unreachable: ${err instanceof Error ? err.message : String(err)}`,
      latencyMs: now() - started,
      checkedAt: now(),
    };
  }
}

/**
 * Run a set of named checks with a shared wall-clock budget.
 *
 * A readiness probe that can itself hang is the same bug one layer up, so every
 * check races the budget and a slow one is reported as such rather than holding
 * the response open.
 */
export async function runHealthChecks(
  checks: Record<string, () => Promise<SubsystemHealth>>,
  opts: { budgetMs?: number } = {},
): Promise<Record<string, SubsystemHealth>> {
  const budgetMs = opts.budgetMs ?? 6_000;
  const names = Object.keys(checks);
  const settled = await Promise.all(
    names.map(async (name) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<SubsystemHealth>((resolve) => {
        timer = setTimeout(
          () => resolve({ status: "degraded", detail: `health check did not finish in ${budgetMs}ms` }),
          budgetMs,
        );
      });
      try {
        return await Promise.race([
          checks[name]!().catch((err) => ({
            status: "down" as const,
            detail: err instanceof Error ? err.message : String(err),
          })),
          timeout,
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }),
  );
  return Object.fromEntries(names.map((name, i) => [name, settled[i]!]));
}

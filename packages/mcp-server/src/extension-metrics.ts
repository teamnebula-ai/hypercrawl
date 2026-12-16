/**
 * How well the Collector extension's saves and scrapes work, per tenant.
 *
 * Two views, because neither sees everything. `requests` is what reached this
 * server, counted at the socket, so a request refused before sign-in counts and
 * so does one whose popup closed first. `attempts` is what the extension says
 * happened, so a save that never reached the server counts too.
 *
 * Counts, times and reasons only: never cookies, keys, page addresses or rows.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

export const EXTENSION_FLOWS = ["save_login", "save_linkedin", "refresh_linkedin", "scrape_page"] as const;
export const EXTENSION_REASONS = [
  "no_cookies", "permission_declined", "nothing_found", "network", "timeout", "closed",
  "bad_request", "unauthorized", "forbidden", "conflict", "too_large", "not_signed_in", "rate_limited", "server_error", "other",
] as const;
export type ExtensionReason = (typeof EXTENSION_REASONS)[number];

/** One finished request or attempt. `reason` is set only when it failed. */
export interface ExtensionSample {
  name: string;
  at: number;
  ms: number;
  reason?: ExtensionReason;
  version?: string;
  /** Save flows only: the site whose login was saved. */
  site?: string;
}

const version = z.string().regex(/^\d{1,5}(\.\d{1,5}){0,3}$/);
const site = z.string().max(253).regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);

/** Body of POST /v1/extension/events. */
export const extensionEventsInput = z.object({
  version,
  events: z.array(z.object({
    flow: z.enum(EXTENSION_FLOWS),
    at: z.number().int().positive(),
    ms: z.number().int().min(0).max(3_600_000),
    reason: z.enum(EXTENSION_REASONS).optional(),
    site: site.optional(),
  }).strict().refine((e) => e.site === undefined || e.flow !== "scrape_page", "scrape_page events carry no site")).min(1).max(50),
}).strict();

const BY_STATUS: Record<number, ExtensionReason> = {
  400: "bad_request", 401: "unauthorized", 403: "forbidden", 408: "timeout", 409: "conflict", 413: "too_large", 415: "bad_request",
  422: "not_signed_in", 429: "rate_limited",
};

/** Why a response counts as failed, or undefined when it succeeded. */
export function reasonForStatus(status: number): ExtensionReason | undefined {
  if (status >= 200 && status < 300) return undefined;
  return BY_STATUS[status] ?? (status >= 500 ? "server_error" : "other");
}

export interface ExtensionStats {
  total: number;
  failed: number;
  errorRate: number;
  p50Ms: number;
  p95Ms: number;
  reasons: Record<string, number>;
}

function stats(samples: ExtensionSample[]): ExtensionStats {
  const ms = samples.map((s) => s.ms).sort((a, b) => a - b);
  // Nearest rank, so the p95 of a handful of saves is the slowest one, not an average.
  const rank = (p: number) => ms[Math.max(0, Math.ceil((p / 100) * ms.length) - 1)] ?? 0;
  const reasons: Record<string, number> = {};
  for (const s of samples) if (s.reason) reasons[s.reason] = (reasons[s.reason] ?? 0) + 1;
  const failed = samples.filter((s) => s.reason).length;
  return {
    total: samples.length, failed,
    errorRate: samples.length ? Math.round((failed / samples.length) * 1000) / 1000 : 0,
    p50Ms: rank(50), p95Ms: rank(95), reasons,
  };
}

function groupBy(samples: ExtensionSample[], key: (s: ExtensionSample) => string | undefined): Record<string, ExtensionSample[]> {
  const groups: Record<string, ExtensionSample[]> = Object.create(null);
  for (const s of samples) {
    const k = key(s);
    if (k) (groups[k] ??= []).push(s);
  }
  return groups;
}

const perGroup = (groups: Record<string, ExtensionSample[]>) =>
  Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, stats(v)]));

function view(samples: ExtensionSample[]) {
  return {
    since: samples.length ? new Date(Math.min(...samples.map((s) => s.at))).toISOString() : null,
    ...stats(samples),
    byFlow: perGroup(groupBy(samples, (s) => s.name)),
    byVersion: perGroup(groupBy(samples, (s) => s.version ?? "not reported")),
  };
}

export class ExtensionRing {
  private readonly requests: ExtensionSample[] = [];
  private readonly attempts: ExtensionSample[] = [];
  constructor(private readonly capacity = 500) {}

  private keep(buf: ExtensionSample[], s: ExtensionSample): void {
    buf.push(s);
    if (buf.length > this.capacity) buf.splice(0, buf.length - this.capacity);
  }
  request(s: ExtensionSample): void { this.keep(this.requests, s); }
  attempt(s: ExtensionSample): void { this.keep(this.attempts, s); }

  summary() {
    const failing = groupBy(this.attempts.filter((s) => s.reason), (s) => s.site);
    return {
      requests: view(this.requests),
      attempts: { ...view(this.attempts), failingSites: Object.fromEntries(Object.entries(failing).map(([k, v]) => [k, v.length])) },
    };
  }
}

const rings = new Map<string, ExtensionRing>();

/** This process's ring for a tenant, shared by the HTTP server and hypercrawl_metrics. */
export function extensionRing(tenantId: string): ExtensionRing {
  let ring = rings.get(tenantId);
  if (!ring) {
    ring = new ExtensionRing(Number(process.env.HYPERCRAWL_EVENT_RING ?? 500));
    rings.set(tenantId, ring);
  }
  return ring;
}

const ROUTES: Record<string, string> = { "/v1/sessions": "save_login", "/v1/datasets": "scrape_page" };

/**
 * Count one extension request when its response ends. Call it before any check
 * that can refuse the request. Everything is logged, without the tenant; the
 * tenant's own numbers get it only when the key on the request is valid.
 */
export function trackExtensionRequest(
  req: IncomingMessage,
  res: ServerResponse,
  tenantFor: (req: IncomingMessage) => Promise<string | undefined>,
  now: () => number = Date.now,
): void {
  const name = ROUTES[(req.url ?? "").split("?")[0] ?? ""];
  if (!name || req.method !== "POST" || !/^chrome-extension:\/\//.test(req.headers.origin ?? "")) return;
  const at = now();
  const header = req.headers["x-hypercrawl-extension"];
  const parsed = version.safeParse(header);
  res.once("close", () => {
    const reason = res.writableFinished ? reasonForStatus(res.statusCode) : "closed";
    const sample: ExtensionSample = { name, at, ms: now() - at, ...(reason ? { reason } : {}), ...(parsed.success ? { version: parsed.data } : {}) };
    console.error(`[hypercrawl:extension] ${JSON.stringify({ ...sample, status: res.writableFinished ? res.statusCode : null })}`);
    tenantFor(req).then((tenant) => { if (tenant) extensionRing(tenant).request(sample); }, () => undefined);
  });
}

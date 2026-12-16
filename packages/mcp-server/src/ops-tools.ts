import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { rollup, type AcquireRecord } from "@hypercrawl/core";
import type { ExtensionRing } from "./extension-metrics.js";

/**
 * Bounded in-memory record buffer.
 *
 * observability.ts can roll records up, but nothing retained them between
 * calls, so the numbers were unreachable. This makes metrics/events/speed real
 * with no database; the durable version lands in Plan 6 over the `runs` table.
 */
export class EventRing {
  private readonly buf: AcquireRecord[] = [];
  constructor(private readonly capacity = 500) {}

  push(r: AcquireRecord): void {
    this.buf.push(r);
    if (this.buf.length > this.capacity) {
      this.buf.splice(0, this.buf.length - this.capacity);
    }
  }

  /** The newest `n` records, oldest first. */
  recent(n: number): AcquireRecord[] {
    return this.buf.slice(Math.max(0, this.buf.length - n));
  }

  all(): AcquireRecord[] {
    return [...this.buf];
  }
}

/**
 * One EventRing per tenant, owned by the process.
 *
 * The HTTP transport builds an McpServer per request, so a ring created inside
 * createServer was thrown away with its request: acquire wrote to one ring and
 * events/metrics/speed read a fresh, empty one. Keying by tenant keeps one
 * tenant's URLs out of another's events now that the ring outlives the request.
 */
export class TenantEventRings {
  private readonly rings = new Map<string, EventRing>();
  constructor(private readonly capacity = 500) {}

  for(tenantId: string): EventRing {
    let ring = this.rings.get(tenantId);
    if (!ring) {
      ring = new EventRing(this.capacity);
      this.rings.set(tenantId, ring);
    }
    return ring;
  }
}

/**
 * A Collector save the server accepted and verified. Domain, count, and time
 * only — never cookie values. `hypercrawl_events` appends these after the
 * acquisition rows so an agent can see that a fresh login is available.
 */
export interface SessionNotice {
  kind: "session.saved";
  domain: string;
  cookieCount: number;
  savedAt: string;
  verified: true;
}

export class SessionNoticeRing {
  private readonly buf: SessionNotice[] = [];
  constructor(private readonly capacity = 500) {}

  push(notice: SessionNotice): void {
    this.buf.push(notice);
    if (this.buf.length > this.capacity) this.buf.splice(0, this.buf.length - this.capacity);
  }

  recent(n: number): SessionNotice[] {
    return this.buf.slice(Math.max(0, this.buf.length - n));
  }
}

export class TenantSessionNotices {
  private readonly rings = new Map<string, SessionNoticeRing>();
  constructor(private readonly capacity = 500) {}

  for(tenantId: string): SessionNoticeRing {
    let ring = this.rings.get(tenantId);
    if (!ring) {
      ring = new SessionNoticeRing(this.capacity);
      this.rings.set(tenantId, ring);
    }
    return ring;
  }
}

let processSessionNotices: TenantSessionNotices | undefined;

/** One notice ring per tenant, shared by the REST save path and hypercrawl_events. */
export function processSessionNoticeStore(): TenantSessionNotices {
  processSessionNotices ??= new TenantSessionNotices(Number(process.env.HYPERCRAWL_EVENT_RING ?? 500));
  return processSessionNotices;
}

/** p-th percentile of a numeric sample; 0 for an empty sample. */
function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const i = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[i]!;
}

export interface OpsDeps {
  ring: EventRing;
  /** Verified Collector saves for this tenant. Omitted, events stay acquisition-only. */
  sessionNotices?: { recent(n: number): SessionNotice[] };
  /** This tenant's Collector extension saves and scrapes. Omitted, metrics leave them out. */
  extension?: Pick<ExtensionRing, "summary">;
  version: string;
  /**
   * One line per configured/missing capability. INJECTED: the capability report
   * lives in @hypercrawl/cli, which already depends on this package, so importing
   * it would close a dependency cycle. Absent, hypercrawl_setup says so.
   */
  doctor?: () => Promise<string[]>;
}

export function registerOpsTools(server: McpServer, deps: OpsDeps): void {
  server.registerTool(
    "hypercrawl_metrics",
    {
      description:
        "Aggregate acquisition metrics for this process: per-rung success rate, cost, and " +
        "latency. Use it to see which ladder rung is actually carrying traffic and what it costs. " +
        "`extension` is the Chrome extension's error rate, failure reasons and p50/p95 time.",
      inputSchema: {},
    },
    async () => ({
      content: [{
        type: "text" as const,
        text: JSON.stringify({ ...rollup(deps.ring.all()), ...(deps.extension ? { extension: deps.extension.summary() } : {}) }, null, 2),
      }],
    }),
  );

  server.registerTool(
    "hypercrawl_events",
    {
      description:
        "The most recent individual acquisition records (URL, rung, outcome, cost, duration), " +
        "followed by any session.saved notices (domain, cookie count, saved time, verified). " +
        "A session.saved notice means a Collector login was stored and confirmed signed in. " +
        "Notices never include cookie values. Use this when a rollup looks wrong and you need " +
        "the raw attempts behind it, or to see that a fresh login is available.",
      inputSchema: { limit: z.number().int().positive().max(500).optional() },
    },
    async ({ limit }) => ({
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            [...deps.ring.recent(limit ?? 50), ...(deps.sessionNotices?.recent(limit ?? 50) ?? [])],
            null,
            2,
          ),
        },
      ],
    }),
  );

  server.registerTool(
    "hypercrawl_speed",
    {
      description:
        "Cost-of-time percentiles (p50/p90/p99) across retained acquisitions, overall and per " +
        "rung, measured in Hermes/agent SLOT-SECONDS. AcquireRecord carries no wall-clock " +
        "duration, so this is not request latency — it is how much agent time each rung spends.",
      inputSchema: {},
    },
    async () => {
      const all = deps.ring.all();
      // slotSeconds is the only duration AcquireRecord actually carries. Reporting a
      // wall-clock `ms` field here (as the plan did) would emit p50/p90/p99 of 0 for
      // every rung while looking authoritative — confident numbers over absent data.
      const secsOf = (r: AcquireRecord) => r.slotSeconds;

      const byTier = new Map<number, number[]>();
      for (const r of all) {
        byTier.set(r.tier, [...(byTier.get(r.tier) ?? []), secsOf(r)]);
      }
      const secs = all.map(secsOf);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                count: all.length,
                unit: "slotSeconds",
                overall: {
                  p50: percentile(secs, 50),
                  p90: percentile(secs, 90),
                  p99: percentile(secs, 99),
                },
                perTier: [...byTier.entries()]
                  .sort(([a], [b]) => a - b)
                  .map(([tier, xs]) => ({
                    tier,
                    count: xs.length,
                    p50: percentile(xs, 50),
                    p90: percentile(xs, 90),
                  })),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "hypercrawl_setup",
    {
      description:
        "Report which capabilities are configured and which are inert for want of a credential " +
        "(unblocker, captcha solver, proxies, database, LLM key). Every tier degrades silently " +
        "when unconfigured, so this is how you tell 'not applicable' from 'never wired up'.",
      inputSchema: {},
    },
    async () => {
      if (!deps.doctor) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text:
                `HyperCrawl ${deps.version}\n` +
                "capability report is not wired on this server; it is available when started " +
                "via `hypercrawl serve`. Reporting this rather than an empty list, which would " +
                "read as “nothing configured”.",
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: [`HyperCrawl ${deps.version}`, ...(await deps.doctor())].join("\n"),
          },
        ],
      };
    },
  );
}

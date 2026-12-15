/**
 * The shared request log: hypercrawl.route_requests (db migration 0029).
 *
 * Without a client, each call runs inside withTenantContext(tenantId) so FORCE
 * RLS confines it to that tenant (the production default). With a client it is
 * used as given: the tx of an enclosing withTenantContext, or a service client
 * in tests and maintenance code. Queries also filter by tenant_id explicitly.
 */
import { routeRequests, withTenantContext, type Db } from "@hypercrawl/db";
import { and, eq, lt, sql } from "@hypercrawl/db/orm";
import type { RouteLogStore } from "./store.js";
import type { AuthState, RouteKey, RouteOutcome, RouteRecord } from "./types.js";

interface Row {
  host: string;
  path_template: string;
  intent: string;
  auth_state: string;
  page_class: string | null;
  hour: number;
  candidate_id: string;
  outcome: string;
  failure_kind: string | null;
  latency_ms: number;
  proxy_bytes: string | number;
  proxy_usd: number;
  model_usd: number;
  usd: number;
  created_at: Date | string;
}

const toRecord = (r: Row): RouteRecord => ({
  features: {
    host: r.host, pathTemplate: r.path_template, intent: r.intent,
    authState: r.auth_state as AuthState, pageClass: r.page_class, hour: Number(r.hour),
  },
  candidateId: r.candidate_id,
  outcome: r.outcome as RouteOutcome,
  failureKind: r.failure_kind,
  latencyMs: Number(r.latency_ms),
  proxyBytes: Number(r.proxy_bytes),
  proxyUsd: Number(r.proxy_usd),
  modelUsd: Number(r.model_usd),
  usd: Number(r.usd),
  at: new Date(r.created_at).getTime(),
});

export class PostgresRouteLogStore implements RouteLogStore {
  private readonly db?: Db;

  constructor(opts: { db?: Db } = {}) {
    this.db = opts.db;
  }

  private run<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
    return this.db ? fn(this.db) : withTenantContext(tenantId, fn);
  }

  async append(tenantId: string, r: RouteRecord): Promise<void> {
    await this.run(tenantId, (db) => db.insert(routeRequests).values({
      tenantId,
      host: r.features.host,
      pathTemplate: r.features.pathTemplate,
      intent: r.features.intent,
      authState: r.features.authState,
      pageClass: r.features.pageClass ?? null,
      hour: r.features.hour,
      candidateId: r.candidateId,
      outcome: r.outcome,
      failureKind: r.failureKind,
      latencyMs: Math.round(r.latencyMs),
      proxyBytes: Math.round(r.proxyBytes),
      proxyUsd: r.proxyUsd,
      modelUsd: r.modelUsd,
      usd: r.usd,
      createdAt: new Date(r.at),
    }));
  }

  async prune(tenantId: string, beforeMs: number): Promise<number> {
    const deleted = await this.run(tenantId, (db) => db.delete(routeRequests)
      .where(and(eq(routeRequests.tenantId, tenantId), lt(routeRequests.createdAt, new Date(beforeMs))))
      .returning({ id: routeRequests.id }));
    return deleted.length;
  }

  async recent(tenantId: string, key: RouteKey, perCandidate: number): Promise<RouteRecord[]> {
    const n = Math.max(1, Math.floor(perCandidate));
    const res = await this.run(tenantId, (db) => db.execute(sql`
      SELECT * FROM (
        SELECT r.*, row_number() OVER (PARTITION BY candidate_id ORDER BY created_at DESC, id DESC) AS rn
        FROM hypercrawl.route_requests r
        WHERE tenant_id = ${tenantId} AND host = ${key.host} AND path_template = ${key.pathTemplate} AND intent = ${key.intent}
      ) ranked
      WHERE rn <= ${n}
      ORDER BY created_at DESC, id DESC`));
    return (res.rows as unknown as Row[]).map(toRecord);
  }
}

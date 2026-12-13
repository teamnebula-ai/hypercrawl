/**
 * The database boundary every registry store uses.
 *
 * A store constructed WITHOUT a client runs each tenant-scoped method inside
 * withTenantContext(tenantId): its own transaction, SET LOCAL ROLE hypercrawl_app
 * and app.current_tenant_id, so RLS confines it to that tenant even if a query
 * forgets its tenant filter. This is the production default on every request path.
 *
 * A store constructed WITH a client uses that client as given. Callers pass the
 * `tx` of an enclosing withTenantContext (run-wiring does this), or a service
 * client in tests and maintenance code that owns its own boundary.
 *
 * Methods that are cross-tenant by design (worker claims, credential lookup by
 * hash, retention sweeps) use {@link serviceDb} explicitly and say so.
 */

import { getDb, withTenantContext, type Db } from "@hypercrawl/db";

export function inTenant<T>(injected: Db | undefined, tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  if (injected) return fn(injected);
  return withTenantContext(tenantId, fn);
}

/** The BYPASSRLS service client, for cross-tenant work only. */
export function serviceDb(injected: Db | undefined): Db {
  return injected ?? getDb();
}

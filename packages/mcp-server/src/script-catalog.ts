/**
 * Durable authored action scripts (Phase 8 C3): every version of each script a tenant
 * authored, or a run healed, in hypercrawl.authored_scripts (db migrations 0030 and 0031,
 * FORCE RLS), one version line per host the script was authored on. A restarted server,
 * or another replica, runs them without authoring again. Each call runs in the tenant's RLS context, chosen the same way as the receipts store.
 */
import { appDatabaseUrl } from "@hypercrawl/db";
import { PostgresScriptCatalog, type ScriptCatalog } from "@hypercrawl/scripts";
import { pgTenantRunner, type TenantQueryRunner } from "./script-receipts.js";

/** A ScriptCatalog whose every call runs inside the current tenant's context. */
export function tenantScriptCatalog(run: TenantQueryRunner, tenant: () => string): ScriptCatalog {
  const on = <T>(fn: (c: PostgresScriptCatalog) => Promise<T>) => {
    const t = tenant();
    return run(t, (q) => fn(new PostgresScriptCatalog(q, t)));
  };
  return {
    get: (id, host) => on((c) => c.get(id, host)),
    put: (script) => on((c) => c.put(script)),
    ids: () => on((c) => c.ids()),
    versions: (id, host) => on((c) => c.versions(id, host)),
    getVersion: (id, version, host) => on((c) => c.getVersion(id, version, host)),
    hosts: (id) => on((c) => c.hosts(id)),
  };
}

/** The server's script catalog: Postgres whenever a database is configured, else undefined (process memory). */
export function defaultScriptCatalog(env: NodeJS.ProcessEnv = process.env, tenant: () => string): ScriptCatalog | undefined {
  return appDatabaseUrl(env) ? tenantScriptCatalog(pgTenantRunner, tenant) : undefined;
}

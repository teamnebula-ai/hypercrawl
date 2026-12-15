/**
 * Postgres-backed ScriptCatalog over `hypercrawl.authored_scripts` (Phase 8 C3).
 *
 * One row per (tenant, script id, host, version) holding the whole Script as jsonb: each
 * host the id was authored on has its own version line (migration 0031). get(id, host) is
 * the highest version on that host's line; without a host, the highest version of the id
 * on any host, ties broken by host name so the answer never depends on row order. A stored version is never overwritten: a racing save
 * with other content gets ScriptVersionConflictError. Bound to one tenant at construction.
 * The table comes only from the db package's migrations 0030 and 0031 (tenant FK, FORCE
 * RLS); this package ships no DDL.
 * Under the app role, give it a client whose tenant context (app.current_tenant_id)
 * equals `tenant`, or RLS refuses the rows.
 */
import { ScriptVersionConflictError, sameScriptContent } from "./catalog.js";
import type { Queryable } from "./idempotency-pg.js";
import { ScriptSchema, type Script } from "./schema.js";
import { scriptHostKey, type ScriptCatalog } from "./scripts/library.js";

export const AUTHORED_SCRIPTS_TABLE = "hypercrawl.authored_scripts";

function toScript(value: unknown): Script {
  return ScriptSchema.parse(typeof value === "string" ? JSON.parse(value) : value);
}

export class PostgresScriptCatalog implements ScriptCatalog {
  constructor(private readonly db: Queryable, private readonly tenant: string) {}

  async get(id: string, host?: string): Promise<Script | undefined> {
    const { rows } = host === undefined
      ? await this.db.query(
        `SELECT script FROM ${AUTHORED_SCRIPTS_TABLE} WHERE tenant_id = $1 AND script_id = $2 ORDER BY version DESC, host LIMIT 1`,
        [this.tenant, id],
      )
      : await this.db.query(
        `SELECT script FROM ${AUTHORED_SCRIPTS_TABLE} WHERE tenant_id = $1 AND script_id = $2 AND host = $3 ORDER BY version DESC LIMIT 1`,
        [this.tenant, id, scriptHostKey(host)],
      );
    return rows[0] ? toScript(rows[0].script) : undefined;
  }

  async put(script: Script): Promise<void> {
    const s = ScriptSchema.parse(script);
    const host = scriptHostKey(s.site.host);
    const { rows } = await this.db.query(
      `INSERT INTO ${AUTHORED_SCRIPTS_TABLE} (tenant_id, script_id, version, host, script)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (tenant_id, script_id, host, version) DO NOTHING
       RETURNING id`,
      [this.tenant, s.id, s.version, host, JSON.stringify(s)],
    );
    if (rows.length > 0) return;
    const existing = await this.getVersion(s.id, s.version, host);
    if (existing && sameScriptContent(existing, s)) return;
    throw new ScriptVersionConflictError(s.id, s.version);
  }

  async ids(): Promise<string[]> {
    const { rows } = await this.db.query(
      `SELECT DISTINCT script_id FROM ${AUTHORED_SCRIPTS_TABLE} WHERE tenant_id = $1 ORDER BY script_id`,
      [this.tenant],
    );
    return rows.map((r) => String(r.script_id));
  }

  async hosts(id: string): Promise<string[]> {
    const { rows } = await this.db.query(
      `SELECT DISTINCT host FROM ${AUTHORED_SCRIPTS_TABLE} WHERE tenant_id = $1 AND script_id = $2 ORDER BY host`,
      [this.tenant, id],
    );
    return rows.map((r) => String(r.host));
  }

  async versions(id: string, host?: string): Promise<number[]> {
    const { rows } = host === undefined
      ? await this.db.query(
        `SELECT version FROM ${AUTHORED_SCRIPTS_TABLE} WHERE tenant_id = $1 AND script_id = $2 ORDER BY version`,
        [this.tenant, id],
      )
      : await this.db.query(
        `SELECT version FROM ${AUTHORED_SCRIPTS_TABLE} WHERE tenant_id = $1 AND script_id = $2 AND host = $3 ORDER BY version`,
        [this.tenant, id, scriptHostKey(host)],
      );
    return [...new Set(rows.map((r) => Number(r.version)))];
  }

  async getVersion(id: string, version: number, host?: string): Promise<Script | undefined> {
    const { rows } = host === undefined
      ? await this.db.query(
        `SELECT script FROM ${AUTHORED_SCRIPTS_TABLE} WHERE tenant_id = $1 AND script_id = $2 AND version = $3 ORDER BY host LIMIT 1`,
        [this.tenant, id, version],
      )
      : await this.db.query(
        `SELECT script FROM ${AUTHORED_SCRIPTS_TABLE} WHERE tenant_id = $1 AND script_id = $2 AND version = $3 AND host = $4`,
        [this.tenant, id, version, scriptHostKey(host)],
      );
    return rows[0] ? toScript(rows[0].script) : undefined;
  }
}

/**
 * Registry — the per-tenant learned extraction/crawl template store, on Postgres.
 *
 * Backed by @hypercrawl/db's SERVICE client (BYPASSRLS). Because the service role
 * bypasses RLS, every query filters `tenant_id` EXPLICITLY — tenant isolation here
 * is enforced in code, not by policy. (Request-scoped, RLS-constrained access is a
 * separate concern handled by withTenantContext at the app boundary.)
 *
 * Behavior preserved from the prior sqlite store, verbatim except:
 *   - every method now takes `tenantId` as its FIRST argument, and
 *   - methods are async (Postgres).
 * The `data` jsonb column holds the FULL serialized Template (same as the old
 * `data` TEXT column). `upsert` ON CONFLICT (tenant_id, domain, url_pattern)
 * updates data/version/updated_at WITHOUT resetting hit_count; `bumpHit`
 * increments; `listAll` is ordered by hit_count desc; `findApiTemplate` finds the
 * entry whose tool bears `_ghost_meta.type === 'api'`.
 */

import { and, eq, sql } from "drizzle-orm";
import { getDb, registryEntries, requestLog, type Db } from "@hypercrawl/db";
import { TemplateSchema, type Template, type ApiMeta, type Selector } from "@hypercrawl/shared";
import { classifyHealedSelector, promoteSelectorInTemplate } from "./promote.js";

/** Re-parse the stored jsonb back into a Template, overlaying the live row metadata. */
function rowToTemplate(row: {
  data: unknown;
  hitCount: number;
  version: number;
  updatedAt: Date;
}): Template {
  const parsed = TemplateSchema.parse(row.data);
  return {
    ...parsed,
    hit_count: row.hitCount,
    version: row.version,
    updated_at: row.updatedAt.toISOString(),
  };
}

export class Registry {
  private _db: Db | undefined;

  /**
   * @param db Service-role drizzle client (BYPASSRLS). When omitted, the lazy
   *   service client (getDb()) is resolved on FIRST METHOD CALL — never at
   *   construction — so `new Registry()` doesn't require DATABASE_URL until the
   *   registry is actually queried. Tests inject a client bound to an ephemeral
   *   Postgres.
   */
  constructor(db?: Db) {
    this._db = db;
  }

  /** Resolve the backing client lazily (injected client, else service getDb()). */
  private get db(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  async upsert(tenantId: string, t: Template): Promise<void> {
    await this.db
      .insert(registryEntries)
      .values({
        tenantId,
        domain: t.domain,
        urlPattern: t.url_pattern,
        data: t as unknown,
        hitCount: t.hit_count,
        version: t.version,
        createdAt: new Date(t.created_at),
        updatedAt: new Date(t.updated_at),
      })
      .onConflictDoUpdate({
        target: [registryEntries.tenantId, registryEntries.domain, registryEntries.urlPattern],
        // NOTE: hit_count is intentionally NOT updated here — an upsert must not
        // reset the accumulated hit count (matches the prior sqlite semantics).
        set: {
          data: t as unknown,
          version: t.version,
          updatedAt: new Date(t.updated_at),
        },
      });
  }

  async get(tenantId: string, domain: string, urlPattern: string): Promise<Template | null> {
    const rows = await this.db
      .select()
      .from(registryEntries)
      .where(
        and(
          eq(registryEntries.tenantId, tenantId),
          eq(registryEntries.domain, domain),
          eq(registryEntries.urlPattern, urlPattern),
        ),
      )
      .limit(1);
    const row = rows[0];
    return row ? rowToTemplate(row) : null;
  }

  async findByDomain(tenantId: string, domain: string): Promise<Template[]> {
    const rows = await this.db
      .select()
      .from(registryEntries)
      .where(and(eq(registryEntries.tenantId, tenantId), eq(registryEntries.domain, domain)));
    return rows.map(rowToTemplate);
  }

  async listAll(tenantId: string): Promise<Template[]> {
    const rows = await this.db
      .select()
      .from(registryEntries)
      .where(eq(registryEntries.tenantId, tenantId))
      .orderBy(sql`${registryEntries.hitCount} DESC`);
    return rows.map(rowToTemplate);
  }

  /**
   * Delete exactly one template row, identified by its unique key
   * (tenant_id, domain, url_pattern). Returns the number of rows removed (0 or
   * 1) so callers can report "not found" instead of a silent success.
   */
  async delete(tenantId: string, domain: string, urlPattern: string): Promise<number> {
    const removed = await this.db
      .delete(registryEntries)
      .where(
        and(
          eq(registryEntries.tenantId, tenantId),
          eq(registryEntries.domain, domain),
          eq(registryEntries.urlPattern, urlPattern),
        ),
      )
      .returning({ id: registryEntries.id });
    return removed.length;
  }

  async bumpHit(tenantId: string, domain: string, urlPattern: string): Promise<void> {
    await this.db
      .update(registryEntries)
      .set({ hitCount: sql`${registryEntries.hitCount} + 1` })
      .where(
        and(
          eq(registryEntries.tenantId, tenantId),
          eq(registryEntries.domain, domain),
          eq(registryEntries.urlPattern, urlPattern),
        ),
      );
  }

  async upsertApiTemplate(
    tenantId: string,
    meta: ApiMeta,
    opts?: { templateVersion?: string; now?: () => Date },
  ): Promise<void> {
    const now = opts?.now ?? (() => new Date());
    const ts = now().toISOString();
    const template: Template = {
      domain: meta.domain,
      url_pattern: meta.url_pattern,
      template_version: opts?.templateVersion ?? "1.0.0",
      version: meta.version,
      hit_count: 0,
      created_at: ts,
      updated_at: ts,
      tools: [
        {
          name: `${meta.domain}_api`,
          description: `Replay captured API request for ${meta.domain}`,
          inputSchema: {},
          _ghost_meta: meta,
        },
      ],
    };
    await this.upsert(tenantId, template);
  }

  async findApiTemplate(
    tenantId: string,
    domain: string,
    urlPattern?: string,
  ): Promise<{ template: Template; meta: ApiMeta } | null> {
    for (const template of await this.findByDomain(tenantId, domain)) {
      if (urlPattern !== undefined && template.url_pattern !== urlPattern) continue;
      const tool = template.tools.find((t) => t._ghost_meta.type === "api");
      if (tool) return { template, meta: tool._ghost_meta as ApiMeta };
    }
    return null;
  }

  /**
   * Self-repair a stored template after the heal cascade recovered a broken
   * field. Loads the template, appends the recovered selector to the field's
   * fallbacks (bumping the version), and persists it via `upsert` — which
   * preserves the accumulated hit_count. The recovered selector's `method` is
   * classified from its shape (id/data hooks → by_data, else by_context).
   *
   * Returns true when a repair was written, false when nothing changed (no such
   * template/field, or the selector was already known) — so callers can fire it
   * after every extract without worrying about redundant writes.
   */
  async promoteHealedSelector(
    tenantId: string,
    domain: string,
    urlPattern: string,
    field: string,
    healed: { selector: string; confidence: number },
    opts?: { now?: () => Date },
  ): Promise<boolean> {
    const template = await this.get(tenantId, domain, urlPattern);
    if (!template) return false;
    const now = opts?.now ?? (() => new Date());
    const selector: Selector = {
      method: classifyHealedSelector(healed.selector),
      selector: healed.selector,
      confidence: healed.confidence,
    };
    const { template: next, changed } = promoteSelectorInTemplate(
      template,
      field,
      selector,
      now().toISOString(),
    );
    if (!changed) return false;
    await this.upsert(tenantId, next);
    return true;
  }

  async recordRequest(tenantId: string, domain: string, status: string): Promise<void> {
    await this.db.insert(requestLog).values({ tenantId, domain, status });
  }

  /**
   * Import an old single-tenant sqlite registry's `entries` into this tenant.
   * better-sqlite3 is a devDependency loaded lazily so the runtime never pulls
   * in the native module (the live engine no longer touches sqlite).
   */
  async importLegacy(srcSqlitePath: string, tenantId = "local"): Promise<number> {
    const { default: Database } = await import("better-sqlite3");
    const src = new Database(srcSqlitePath, { readonly: true });
    try {
      const rows = src.prepare(`SELECT * FROM entries`).all() as Array<{
        domain: string;
        url_pattern: string;
        data: string;
        hit_count: number;
        version: number;
        created_at: string;
        updated_at: string;
      }>;
      for (const row of rows) {
        await this.db
          .insert(registryEntries)
          .values({
            tenantId,
            domain: row.domain,
            urlPattern: row.url_pattern,
            data: JSON.parse(row.data),
            hitCount: row.hit_count,
            version: row.version,
            createdAt: new Date(row.created_at),
            updatedAt: new Date(row.updated_at),
          })
          .onConflictDoUpdate({
            target: [registryEntries.tenantId, registryEntries.domain, registryEntries.urlPattern],
            set: {
              data: JSON.parse(row.data),
              hitCount: row.hit_count,
              version: row.version,
              updatedAt: new Date(row.updated_at),
            },
          });
      }
      return rows.length;
    } finally {
      src.close();
    }
  }
}

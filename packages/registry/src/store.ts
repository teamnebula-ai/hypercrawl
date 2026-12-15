/**
 * Registry — the per-tenant learned extraction/crawl template store, on Postgres.
 *
 * Every method runs as the RLS-bound app role inside withTenantContext (see
 * tenant-db.ts) unless a client is injected, and still filters `tenant_id`
 * explicitly: the policy and the query each enforce isolation.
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

import { and, eq, sql } from "@hypercrawl/db/orm";
import { registryEntries, requestLog, type Db } from "@hypercrawl/db";
import { inTenant } from "./tenant-db.js";
import { TemplateSchema, type Template, type ApiMeta, type Selector, type ToolDef } from "@hypercrawl/shared";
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
   * @param db Optional client used as-is (an enclosing withTenantContext tx, or a
   *   test/maintenance client). When omitted, every method runs inside
   *   withTenantContext(tenantId) as the RLS-bound app role (tenant-db.ts), and
   *   nothing connects until a method is called.
   */
  constructor(db?: Db) {
    this._db = db;
  }

  private scope<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
    return inTenant(this._db, tenantId, fn);
  }

  async upsert(tenantId: string, t: Template): Promise<void> {
    return this.scope(tenantId, async (db) => {
      await db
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
    });
  }

  async get(tenantId: string, domain: string, urlPattern: string): Promise<Template | null> {
    return this.scope(tenantId, async (db) => {
      const rows = await db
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
    });
  }

  async findByDomain(tenantId: string, domain: string): Promise<Template[]> {
    return this.scope(tenantId, async (db) => {
      const rows = await db
        .select()
        .from(registryEntries)
        .where(and(eq(registryEntries.tenantId, tenantId), eq(registryEntries.domain, domain)));
      return rows.map(rowToTemplate);
    });
  }

  async listAll(tenantId: string): Promise<Template[]> {
    return this.scope(tenantId, async (db) => {
      const rows = await db
        .select()
        .from(registryEntries)
        .where(eq(registryEntries.tenantId, tenantId))
        .orderBy(sql`${registryEntries.hitCount} DESC`);
      return rows.map(rowToTemplate);
    });
  }

  /**
   * Delete exactly one template row, identified by its unique key
   * (tenant_id, domain, url_pattern). Returns the number of rows removed (0 or
   * 1) so callers can report "not found" instead of a silent success.
   */
  async delete(tenantId: string, domain: string, urlPattern: string): Promise<number> {
    return this.scope(tenantId, async (db) => {
      const removed = await db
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
    });
  }

  async bumpHit(tenantId: string, domain: string, urlPattern: string): Promise<void> {
    return this.scope(tenantId, async (db) => {
      await db
        .update(registryEntries)
        .set({ hitCount: sql`${registryEntries.hitCount} + 1` })
        .where(
          and(
            eq(registryEntries.tenantId, tenantId),
            eq(registryEntries.domain, domain),
            eq(registryEntries.urlPattern, urlPattern),
          ),
        );
    });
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
    return this.scope(tenantId, async (db) => {
      const now = opts?.now ?? (() => new Date());
      const selector: Selector = {
        method: classifyHealedSelector(healed.selector),
        selector: healed.selector,
        confidence: healed.confidence,
      };
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const current = await this.get(tenantId, domain, urlPattern);
        if (!current) return false;
        const updatedAt = now();
        const { template: next, changed } = promoteSelectorInTemplate(
          current,
          field,
          selector,
          updatedAt.toISOString(),
        );
        if (!changed) return false;
        const rows = await db
          .update(registryEntries)
          .set({ data: next as unknown, version: next.version, updatedAt })
          .where(
            and(
              eq(registryEntries.tenantId, tenantId),
              eq(registryEntries.domain, domain),
              eq(registryEntries.urlPattern, urlPattern),
              eq(registryEntries.version, current.version),
            ),
          )
          .returning({ version: registryEntries.version });
        if (rows.length > 0) return true;
      }
      return false;
    });
  }

  /**
   * Replace one regenerated tool without overwriting concurrent sibling edits.
   * The version predicate is an optimistic lock; a collision reloads the latest
   * template, reapplies only this tool, and retries.
   */
  async promoteRegeneratedTool(
    tenantId: string,
    domain: string,
    urlPattern: string,
    tool: ToolDef,
    opts?: { now?: () => Date; signal?: AbortSignal },
  ): Promise<boolean> {
    return this.scope(tenantId, async (db) => {
      const now = opts?.now ?? (() => new Date());
      for (let attempt = 0; attempt < 5; attempt += 1) {
        opts?.signal?.throwIfAborted();
        const current = await this.get(tenantId, domain, urlPattern);
        opts?.signal?.throwIfAborted();
        if (!current || !current.tools.some((candidate) => candidate.name === tool.name)) return false;
        const updatedAt = now();
        const next: Template = {
          ...current,
          version: current.version + 1,
          updated_at: updatedAt.toISOString(),
          tools: current.tools.map((candidate) => candidate.name === tool.name ? tool : candidate),
        };
        const rows = await db
          .update(registryEntries)
          .set({ data: next as unknown, version: next.version, updatedAt })
          .where(
            and(
              eq(registryEntries.tenantId, tenantId),
              eq(registryEntries.domain, domain),
              eq(registryEntries.urlPattern, urlPattern),
              eq(registryEntries.version, current.version),
            ),
          )
          .returning({ version: registryEntries.version });
        opts?.signal?.throwIfAborted();
        if (rows.length > 0) return true;
      }
      return false;
    });
  }

  async recordRequest(tenantId: string, domain: string, status: string): Promise<void> {
    return this.scope(tenantId, async (db) => {
      await db.insert(requestLog).values({ tenantId, domain, status });
    });
  }

  /**
   * Import an old single-tenant sqlite registry's `entries` into this tenant.
   * better-sqlite3 is a devDependency loaded lazily so the runtime never pulls
   * in the native module (the live engine no longer touches sqlite).
   */
  async importLegacy(srcSqlitePath: string, tenantId = "local"): Promise<number> {
    return this.scope(tenantId, async (db) => {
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
          await db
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
    });
  }
}

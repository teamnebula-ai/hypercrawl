import Database from "better-sqlite3";
import { TemplateSchema, type Template, type ApiMeta } from "@hypercrawl/shared";
import type { DB } from "./db.js";

interface Row {
  domain: string;
  url_pattern: string;
  data: string;
  hit_count: number;
  version: number;
  created_at: string;
  updated_at: string;
}

function rowToTemplate(row: Row): Template {
  const parsed = TemplateSchema.parse(JSON.parse(row.data));
  return { ...parsed, hit_count: row.hit_count, version: row.version, updated_at: row.updated_at };
}

export class Registry {
  constructor(private db: DB) {}

  upsert(t: Template): void {
    this.db
      .prepare(
        `INSERT INTO entries (domain, url_pattern, data, hit_count, version, created_at, updated_at)
         VALUES (@domain, @url_pattern, @data, @hit_count, @version, @created_at, @updated_at)
         ON CONFLICT(domain, url_pattern) DO UPDATE SET
           data = excluded.data, version = excluded.version, updated_at = excluded.updated_at`,
      )
      .run({
        domain: t.domain,
        url_pattern: t.url_pattern,
        data: JSON.stringify(t),
        hit_count: t.hit_count,
        version: t.version,
        created_at: t.created_at,
        updated_at: t.updated_at,
      });
  }

  get(domain: string, urlPattern: string): Template | null {
    const row = this.db
      .prepare(`SELECT * FROM entries WHERE domain = ? AND url_pattern = ?`)
      .get(domain, urlPattern) as Row | undefined;
    return row ? rowToTemplate(row) : null;
  }

  findByDomain(domain: string): Template[] {
    const rows = this.db.prepare(`SELECT * FROM entries WHERE domain = ?`).all(domain) as Row[];
    return rows.map(rowToTemplate);
  }

  listAll(): Template[] {
    const rows = this.db.prepare(`SELECT * FROM entries ORDER BY hit_count DESC`).all() as Row[];
    return rows.map(rowToTemplate);
  }

  bumpHit(domain: string, urlPattern: string): void {
    this.db
      .prepare(`UPDATE entries SET hit_count = hit_count + 1 WHERE domain = ? AND url_pattern = ?`)
      .run(domain, urlPattern);
  }

  upsertApiTemplate(meta: ApiMeta, opts?: { templateVersion?: string; now?: () => Date }): void {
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
    this.upsert(template);
  }

  findApiTemplate(domain: string, urlPattern?: string): { template: Template; meta: ApiMeta } | null {
    for (const template of this.findByDomain(domain)) {
      if (urlPattern !== undefined && template.url_pattern !== urlPattern) continue;
      const tool = template.tools.find((t) => t._ghost_meta.type === "api");
      if (tool) return { template, meta: tool._ghost_meta as ApiMeta };
    }
    return null;
  }

  recordRequest(domain: string, status: string): void {
    this.db
      .prepare(`INSERT INTO request_log (timestamp, domain, status) VALUES (?, ?, ?)`)
      .run(new Date().toISOString(), domain, status);
  }

  importLegacy(srcPath: string): number {
    const src = new Database(srcPath, { readonly: true });
    try {
      const rows = src.prepare(`SELECT * FROM entries`).all() as Row[];
      const tx = this.db.transaction((items: Row[]) => {
        for (const row of items) {
          this.db
            .prepare(
              `INSERT INTO entries (domain, url_pattern, data, hit_count, version, created_at, updated_at)
               VALUES (?,?,?,?,?,?,?)
               ON CONFLICT(domain, url_pattern) DO UPDATE SET
                 data = excluded.data, hit_count = excluded.hit_count,
                 version = excluded.version, updated_at = excluded.updated_at`,
            )
            .run(row.domain, row.url_pattern, row.data, row.hit_count, row.version, row.created_at, row.updated_at);
        }
      });
      tx(rows);
      return rows.length;
    } finally {
      src.close();
    }
  }
}

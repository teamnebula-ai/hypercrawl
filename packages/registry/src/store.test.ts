import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDb } from "./db.js";
import { Registry } from "./store.js";
import { TemplateSchema, type Template, type ApiMeta } from "@hypercrawl/shared";

const dir = mkdtempSync(join(tmpdir(), "hc-store-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function tmpl(domain: string): Template {
  return {
    domain,
    url_pattern: `${domain}/{slug}`,
    template_version: "1.0.0",
    version: 1,
    hit_count: 0,
    created_at: "2026-02-23T00:00:00.000Z",
    updated_at: "2026-02-23T00:00:00.000Z",
    tools: [],
  };
}

describe("Registry", () => {
  it("upserts and gets a template (round-trips through JSON)", () => {
    const reg = new Registry(openDb(join(dir, "a.db")));
    reg.upsert(tmpl("www.reddit.com"));
    const got = reg.get("www.reddit.com", "www.reddit.com/{slug}");
    expect(got?.domain).toBe("www.reddit.com");
  });
  it("findByDomain returns all url_patterns for a domain", () => {
    const reg = new Registry(openDb(join(dir, "b.db")));
    reg.upsert(tmpl("x.com"));
    const second = { ...tmpl("x.com"), url_pattern: "x.com/u/{id}" };
    reg.upsert(second);
    expect(reg.findByDomain("x.com")).toHaveLength(2);
  });
  it("bumpHit increments hit_count", () => {
    const reg = new Registry(openDb(join(dir, "c.db")));
    reg.upsert(tmpl("a.com"));
    reg.bumpHit("a.com", "a.com/{slug}");
    expect(reg.get("a.com", "a.com/{slug}")?.hit_count).toBe(1);
  });
  it("upsertApiTemplate then findApiTemplate round-trips a request-bearing template", () => {
    const reg = new Registry(openDb(join(dir, "e.db")));
    const meta: ApiMeta = {
      domain: "api.shop.com",
      url_pattern: "api.shop.com/products",
      type: "api",
      version: 1,
      generated_at: "2026-02-23T00:00:00.000Z",
      request: {
        url: "https://api.shop.com/products?page=1",
        method: "GET",
        headers: { accept: "application/json" },
      },
    };
    reg.upsertApiTemplate(meta, { now: () => new Date("2026-02-23T00:00:00.000Z") });
    const found = reg.findApiTemplate("api.shop.com");
    expect(found).not.toBeNull();
    expect(found?.meta.type).toBe("api");
    expect(found?.meta.request.url).toBe("https://api.shop.com/products?page=1");
    // Proves the union schema validates an api-bearing template end-to-end.
    expect(() => TemplateSchema.parse(found?.template)).not.toThrow();
  });
  it("findApiTemplate returns null when only selector-templates exist", () => {
    const reg = new Registry(openDb(join(dir, "f.db")));
    const selectorTmpl: Template = {
      ...tmpl("sel.com"),
      tools: [
        {
          name: "sel.com_extract",
          description: "Extract via selectors",
          inputSchema: {},
          _ghost_meta: {
            domain: "sel.com",
            url_pattern: "sel.com/{slug}",
            type: "extract",
            version: 1,
            generated_at: "2026-02-23T00:00:00.000Z",
            selectors: {
              title: {
                primary: { method: "by_data", selector: ".title", confidence: 0.9 },
                fallbacks: [],
              },
            },
          },
        },
      ],
    };
    reg.upsert(selectorTmpl);
    expect(reg.findApiTemplate("sel.com")).toBeNull();
  });
  it("importLegacy copies rows from an old-shape registry.db", () => {
    const legacyPath = join(dir, "legacy.db");
    const legacy = new Database(legacyPath);
    legacy.exec(`CREATE TABLE entries (domain TEXT NOT NULL, url_pattern TEXT NOT NULL,
      data TEXT NOT NULL, hit_count INTEGER DEFAULT 0, version INTEGER DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (domain, url_pattern));`);
    legacy.prepare(`INSERT INTO entries VALUES (?,?,?,?,?,?,?)`).run(
      "old.com", "old.com/{slug}", JSON.stringify(tmpl("old.com")), 5, 1,
      "2026-02-23T00:00:00.000Z", "2026-02-23T00:00:00.000Z",
    );
    legacy.close();

    const reg = new Registry(openDb(join(dir, "d.db")));
    const n = reg.importLegacy(legacyPath);
    expect(n).toBe(1);
    expect(reg.get("old.com", "old.com/{slug}")?.hit_count).toBe(5);
  });
});

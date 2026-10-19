/**
 * Registry store tests — against an EPHEMERAL Postgres (testcontainers).
 *
 * Tenant-scoped: every Registry method takes tenantId first. We seed two tenants
 * (`local`, `other`) so we can also prove cross-tenant isolation at the service
 * layer (the Registry filters tenant_id explicitly since the service role
 * bypasses RLS).
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Registry } from "./store.js";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "./test-helpers.js";
import { TemplateSchema, type Template, type ApiMeta } from "@hypercrawl/shared";

const T = "local";
// The Postgres-backed suite needs testcontainers (Docker). Skip cleanly where
// no container runtime is reachable; it runs fully on CI/dev. See hasContainerRuntime.
const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let reg: Registry;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb([T, "other"]);
    reg = new Registry(env.db);
  }, 180_000);

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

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

describe.skipIf(!RUN)("Registry", () => {
  it("upserts and gets a template (round-trips through JSON)", async () => {
    await reg.upsert(T, tmpl("www.reddit.com"));
    const got = await reg.get(T, "www.reddit.com", "www.reddit.com/{slug}");
    expect(got?.domain).toBe("www.reddit.com");
  });

  it("findByDomain returns all url_patterns for a domain", async () => {
    await reg.upsert(T, tmpl("x.com"));
    const second = { ...tmpl("x.com"), url_pattern: "x.com/u/{id}" };
    await reg.upsert(T, second);
    expect(await reg.findByDomain(T, "x.com")).toHaveLength(2);
  });

  it("bumpHit increments hit_count", async () => {
    await reg.upsert(T, tmpl("a.com"));
    await reg.bumpHit(T, "a.com", "a.com/{slug}");
    expect((await reg.get(T, "a.com", "a.com/{slug}"))?.hit_count).toBe(1);
  });

  it("upsert does NOT reset an accumulated hit_count", async () => {
    await reg.upsert(T, tmpl("hits.com"));
    await reg.bumpHit(T, "hits.com", "hits.com/{slug}");
    await reg.bumpHit(T, "hits.com", "hits.com/{slug}");
    // re-upsert (e.g. re-generate) the same key — hit_count must survive.
    await reg.upsert(T, { ...tmpl("hits.com"), version: 2 });
    const got = await reg.get(T, "hits.com", "hits.com/{slug}");
    expect(got?.hit_count).toBe(2);
    expect(got?.version).toBe(2);
  });

  it("listAll orders by hit_count desc (tenant-scoped)", async () => {
    await reg.upsert("other", tmpl("isolated.example"));
    const all = await reg.listAll(T);
    // none of T's rows should be the 'other' tenant's row
    expect(all.find((t) => t.domain === "isolated.example")).toBeUndefined();
    const hits = all.map((t) => t.hit_count);
    const sorted = [...hits].sort((a, b) => b - a);
    expect(hits).toEqual(sorted);
  });

  it("tenant isolation: tenant A cannot see tenant B's entry", async () => {
    await reg.upsert("other", tmpl("only-other.com"));
    expect(await reg.get(T, "only-other.com", "only-other.com/{slug}")).toBeNull();
    expect(await reg.findByDomain(T, "only-other.com")).toHaveLength(0);
  });

  it("upsertApiTemplate then findApiTemplate round-trips a request-bearing template", async () => {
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
    await reg.upsertApiTemplate(T, meta, { now: () => new Date("2026-02-23T00:00:00.000Z") });
    const found = await reg.findApiTemplate(T, "api.shop.com");
    expect(found).not.toBeNull();
    expect(found?.meta.type).toBe("api");
    expect(found?.meta.request.url).toBe("https://api.shop.com/products?page=1");
    expect(() => TemplateSchema.parse(found?.template)).not.toThrow();
  });

  it("findApiTemplate returns null when only selector-templates exist", async () => {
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
    await reg.upsert(T, selectorTmpl);
    expect(await reg.findApiTemplate(T, "sel.com")).toBeNull();
  });

  it("promoteHealedSelector appends a fallback, bumps version, and keeps hit_count", async () => {
    const t: Template = {
      ...tmpl("heal.com"),
      tools: [
        {
          name: "heal.com_extract",
          description: "Extract",
          inputSchema: {},
          _ghost_meta: {
            domain: "heal.com",
            url_pattern: "heal.com/{slug}",
            type: "extract",
            version: 1,
            generated_at: "2026-02-23T00:00:00.000Z",
            selectors: {
              title: {
                primary: { method: "by_data", selector: ".old", confidence: 0.9 },
                fallbacks: [],
              },
            },
          },
        },
      ],
    };
    await reg.upsert(T, t);
    await reg.bumpHit(T, "heal.com", "heal.com/{slug}");

    const wrote = await reg.promoteHealedSelector(
      T,
      "heal.com",
      "heal.com/{slug}",
      "title",
      { selector: "#new-title", confidence: 0.6 },
    );
    expect(wrote).toBe(true);

    const got = await reg.get(T, "heal.com", "heal.com/{slug}");
    expect(got?.version).toBe(2);
    expect(got?.hit_count).toBe(1); // upsert must not reset the accumulated hit
    const meta = got!.tools[0]!._ghost_meta as { selectors: Record<string, { fallbacks: { selector: string; method: string }[] }> };
    const fb = meta.selectors.title!.fallbacks;
    expect(fb).toHaveLength(1);
    expect(fb[0]!.selector).toBe("#new-title");
    expect(fb[0]!.method).toBe("by_data"); // #id hook classified as by_data

    // Idempotent: promoting the same selector again writes nothing.
    const again = await reg.promoteHealedSelector(
      T,
      "heal.com",
      "heal.com/{slug}",
      "title",
      { selector: "#new-title", confidence: 0.6 },
    );
    expect(again).toBe(false);
    expect((await reg.get(T, "heal.com", "heal.com/{slug}"))?.version).toBe(2);
  });

  it("promoteHealedSelector returns false when the template is unknown", async () => {
    const wrote = await reg.promoteHealedSelector(
      T,
      "nope.com",
      "nope.com/{slug}",
      "title",
      { selector: "#x", confidence: 0.5 },
    );
    expect(wrote).toBe(false);
  });

  it("merges concurrent healed selectors without reverting either repair", async () => {
    const current = tmpl("heal-race.com");
    current.tools = [
      {
        name: "product",
        description: "product",
        inputSchema: {},
        _ghost_meta: {
          domain: "heal-race.com",
          url_pattern: "heal-race.com/{slug}",
          type: "extract",
          version: 1,
          generated_at: "2026-02-23T00:00:00.000Z",
          selectors: {
            title: {
              primary: { method: "by_context", selector: ".old-title", confidence: 1 },
              fallbacks: [],
            },
            price: {
              primary: { method: "by_context", selector: ".old-price", confidence: 1 },
              fallbacks: [],
            },
          },
        },
      },
    ];
    await reg.upsert(T, current);

    await Promise.all([
      reg.promoteHealedSelector(
        T, "heal-race.com", "heal-race.com/{slug}", "title",
        { selector: ".new-title", confidence: 0.8 },
      ),
      reg.promoteHealedSelector(
        T, "heal-race.com", "heal-race.com/{slug}", "price",
        { selector: ".new-price", confidence: 0.8 },
      ),
    ]);

    const got = await reg.get(T, "heal-race.com", "heal-race.com/{slug}");
    const meta = got!.tools[0]!._ghost_meta;
    if (!("selectors" in meta)) throw new Error("expected selectors");
    expect(meta.selectors.title!.fallbacks.map((selector) => selector.selector)).toContain(".new-title");
    expect(meta.selectors.price!.fallbacks.map((selector) => selector.selector)).toContain(".new-price");
    expect(got?.version).toBe(3);
  });

  it("merges concurrent regenerated sibling tools without reverting either repair", async () => {
    const makeTool = (name: string, selector: string) => ({
      name,
      description: name,
      inputSchema: {},
      _ghost_meta: {
        domain: "race.com",
        url_pattern: "race.com/{slug}",
        type: "extract" as const,
        version: 1,
        generated_at: "2026-02-23T00:00:00.000Z",
        selectors: {
          value: {
            primary: { method: "by_context" as const, selector, confidence: 1 },
            fallbacks: [],
          },
        },
      },
    });
    await reg.upsert(T, {
      ...tmpl("race.com"),
      tools: [makeTool("first", ".old-first"), makeTool("second", ".old-second")],
    });

    await Promise.all([
      reg.promoteRegeneratedTool(T, "race.com", "race.com/{slug}", makeTool("first", ".new-first")),
      reg.promoteRegeneratedTool(T, "race.com", "race.com/{slug}", makeTool("second", ".new-second")),
    ]);

    const got = await reg.get(T, "race.com", "race.com/{slug}");
    const selectors = Object.fromEntries(got!.tools.map((tool) => {
      const meta = tool._ghost_meta;
      if (!("selectors" in meta)) throw new Error("expected selector tool");
      return [tool.name, meta.selectors.value!.primary.selector];
    }));
    expect(selectors).toEqual({ first: ".new-first", second: ".new-second" });
    expect(got?.version).toBe(3);
  });

  it("does not start regenerated-tool promotion after recovery is aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("recovery deadline exceeded"));
    const tool = tmpl("abort.com").tools[0]!;

    await expect(reg.promoteRegeneratedTool(
      T,
      "abort.com",
      "abort.com/{slug}",
      tool,
      { signal: controller.signal },
    )).rejects.toThrow("recovery deadline exceeded");
  });

  it("importLegacy copies rows from an old-shape registry.db into the tenant", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hc-store-legacy-"));
    try {
      const legacyPath = join(dir, "legacy.db");
      const legacy = new Database(legacyPath);
      const createSql =
        "CREATE TABLE entries (domain TEXT NOT NULL, url_pattern TEXT NOT NULL, " +
        "data TEXT NOT NULL, hit_count INTEGER DEFAULT 0, version INTEGER DEFAULT 1, " +
        "created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (domain, url_pattern));";
      legacy.exec(createSql);
      legacy.prepare(`INSERT INTO entries VALUES (?,?,?,?,?,?,?)`).run(
        "old.com", "old.com/{slug}", JSON.stringify(tmpl("old.com")), 5, 1,
        "2026-02-23T00:00:00.000Z", "2026-02-23T00:00:00.000Z",
      );
      legacy.close();

      const n = await reg.importLegacy(legacyPath, T);
      expect(n).toBe(1);
      expect((await reg.get(T, "old.com", "old.com/{slug}"))?.hit_count).toBe(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { extractEmbeddedData, type EmbeddedDataRecord, type RscRow } from "./hydration.js";

// Regression guard against real-world framework page shapes. Each fixture mirrors
// the structure a representative site emits (RSC stream, Nuxt SSR state, Apollo
// normalized cache) — including the noise scripts (analytics, module preloads)
// that sit alongside the embedded data on a real page. If extractEmbeddedData
// ever regresses on one of these shapes, the corresponding case fails.

const FIXTURES = dirname(fileURLToPath(import.meta.url)) + "/__fixtures__";

function loadFixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

function find(records: EmbeddedDataRecord[], source: string): EmbeddedDataRecord | undefined {
  return records.find((r) => r.source === source);
}

describe("extractEmbeddedData on real-world fixtures", () => {
  describe("Next.js App Router (RSC Flight stream)", () => {
    const html = loadFixture("nextjs-app-router.html");

    it("recovers the raw RSC chunks and the JSON-LD product", () => {
      const records = extractEmbeddedData(html);
      const sources = records.map((r) => r.source).sort();
      expect(sources).toContain("rsc");
      expect(sources).toContain("json-ld");

      const jsonLd = find(records, "json-ld")!.data as {
        "@type": string;
        offers: { price: string };
      };
      expect(jsonLd["@type"]).toBe("Product");
      expect(jsonLd.offers.price).toBe("129.00");
    });

    it("decodes the Flight rows, reassembling the product row split across two pushes", () => {
      const records = extractEmbeddedData(html, { decodeRsc: true });
      const rows = find(records, "rsc-decoded")!.data as RscRow[];

      // The model row whose payload was split mid-string across two self.__next_f
      // pushes must reassemble into a single, fully-parsed object.
      const productRow = rows.find((r) => r.id === "1");
      expect(productRow).toBeDefined();
      const value = productRow!.value as { product: { id: string; price: number; inStock: boolean } };
      expect(value.product.id).toBe("AERO-42");
      expect(value.product.price).toBe(129);
      expect(value.product.inStock).toBe(true);

      // The module-import row carries an "I" tag.
      const moduleRow = rows.find((r) => r.id === "a");
      expect(moduleRow!.tag).toBe("I");

      // The length-prefixed text row decodes to its text.
      const textRow = rows.find((r) => r.id === "b");
      expect(textRow!.tag).toBe("T");
      expect(textRow!.value).toBe("Lightweight everyday trainer.");
    });
  });

  describe("Nuxt SSR state", () => {
    const html = loadFixture("nuxt.html");

    it("recovers window.__NUXT__ and the JSON-LD article", () => {
      const records = extractEmbeddedData(html);

      const nuxt = find(records, "__NUXT__")!.data as {
        data: { trails: { slug: string; name: string; miles: number }[] }[];
        state: { count: number };
        serverRendered: boolean;
      };
      expect(nuxt.serverRendered).toBe(true);
      expect(nuxt.state.count).toBe(2);
      expect(nuxt.data[0]!.trails.map((t) => t.slug)).toEqual(["summit-loop", "ridge-line"]);

      const article = find(records, "json-ld")!.data as { "@type": string; headline: string };
      expect(article["@type"]).toBe("Article");
      expect(article.headline).toBe("Best Trails of 2026");
    });
  });

  describe("Apollo InMemoryCache", () => {
    const html = loadFixture("apollo.html");

    it("recovers the raw flat cache without the normalize flag", () => {
      const records = extractEmbeddedData(html);
      const apollo = find(records, "__APOLLO_STATE__")!.data as Record<string, unknown>;
      expect(apollo["Product:WP-1"]).toMatchObject({ name: "Widget Pro", price: 4900 });
      expect(find(records, "__APOLLO_STATE__-normalized")).toBeUndefined();
    });

    it("denormalizes __ref pointers (incl. a shared vendor) with { normalizeApollo:true }", () => {
      const records = extractEmbeddedData(html, { normalizeApollo: true });
      const normalized = find(records, "__APOLLO_STATE__-normalized")!.data as {
        "product({\"sku\":\"WP-1\"})": { name: string; vendor: { name: string } };
        featured: { name: string; vendor: { name: string } }[];
      };

      // The single-product query field resolves through to the entity + its vendor.
      const product = normalized['product({"sku":"WP-1"})'];
      expect(product.name).toBe("Widget Pro");
      expect(product.vendor.name).toBe("Acme Corp");

      // The list field resolves each ref; the SHARED vendor resolves fully in every branch.
      expect(normalized.featured.map((p) => p.name)).toEqual(["Widget Pro", "Widget Lite"]);
      expect(normalized.featured.every((p) => p.vendor.name === "Acme Corp")).toBe(true);

      // Additive: the raw flat cache is still present.
      expect(find(records, "__APOLLO_STATE__")).toBeDefined();
    });
  });
});

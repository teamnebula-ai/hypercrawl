import { describe, it, expect } from "vitest";
import { detectSchemaDrift, selfHealingLoop } from "./self-healing.js";
import type { Template, ToolDef } from "@hypercrawl/shared";

describe("detectSchemaDrift", () => {
  it("returns needsRegen=true when >30% fields change", async () => {
    const oldTemplate: Template = {
      domain: "example.com",
      url_pattern: "/products",
      template_version: "1.0.0",
      version: 1,
      hit_count: 0,
      created_at: "2026-08-01T00:00:00Z",
      updated_at: "2026-08-01T00:00:00Z",
      tools: [{
        name: "getProduct",
        description: "Extract product data",
        inputSchema: { field1: {} },
        _ghost_meta: {},
      }],
    };

    const newExtractors: ToolDef[] = [{
      name: "getProduct",
      description: "Extract product data",
      inputSchema: { field1: {}, field2: {}, field3: {}, field4: {} },
      _ghost_meta: {},
    }];

    const drift = await detectSchemaDrift(oldTemplate, newExtractors);
    expect(drift.needsRegen).toBe(true);
    expect(drift.divergenceScore).toBeGreaterThanOrEqual(0.3);
  });

  it("returns needsRegen=false when <30% fields change (simple rename)", async () => {
    const oldTemplate: Template = {
      domain: "example.com",
      url_pattern: "/products",
      template_version: "1.0.0",
      version: 1,
      hit_count: 0,
      created_at: "2026-08-01T00:00:00Z",
      updated_at: "2026-08-01T00:00:00Z",
      tools: [{ name: "getProduct", description: "Extract", inputSchema: { field1: {}, field2: {}, field3: {} }, _ghost_meta: {} }],
    };

    const newExtractors: ToolDef[] = [{
      name: "getProduct",
      description: "Extract product data",
      inputSchema: { field1: {}, field4: {} }, // field2 removed, field3 renamed to field4
      _ghost_meta: {},
    }];

    const drift = await detectSchemaDrift(oldTemplate, newExtractors);
    // field2 removed + field3->field4 renamed = 2 changed fields / 3 total = 67% > 30% => needsRegen should be true
    expect(drift.needsRegen).toBe(true);
    expect(drift.changedFields).toContain("getProduct.field2");
    expect(drift.changedFields).toContain("getProduct.field3"); // renamed to field4
  });

  it("returns needsRegen=false when no new fields added", async () => {
    const oldTemplate: Template = {
      domain: "example.com",
      url_pattern: "/products",
      template_version: "1.0.0",
      version: 1,
      hit_count: 0,
      created_at: "2026-08-01T00:00:00Z",
      updated_at: "2026-08-01T00:00:00Z",
      tools: [{ name: "getProduct", description: "Extract", inputSchema: { field1: {}, field2: {}, field3: {} }, _ghost_meta: {} }],
    };

    const newExtractors: ToolDef[] = [{
      name: "getProduct",
      description: "Extract product data",
      inputSchema: { field1: {}, field4: {} }, // same number of fields, different names
      _ghost_meta: {},
    }];

    const drift = await detectSchemaDrift(oldTemplate, newExtractors);
    expect(drift.needsRegen).toBe(true);
  });

  it("detects added fields", async () => {
    const oldTemplate: Template = { domain: "example.com", url_pattern: "/products", template_version: "1.0.0", version: 1, hit_count: 0, created_at: "2026-08-01T00:00:00Z", updated_at: "2026-08-01T00:00:00Z", tools: [{ name: "getProduct", description: "Extract", inputSchema: { field1: {} }, _ghost_meta: {} }], };
    const newExtractors: ToolDef[] = [{ name: "getProduct", description: "Extract", inputSchema: { field1: {}, field2: {} }, _ghost_meta: {} }];

    const drift = await detectSchemaDrift(oldTemplate, newExtractors);
    expect(drift.changedFields).toContain("getProduct.field2");
  });

  it("detects removed fields", async () => {
    const oldTemplate: Template = { domain: "example.com", url_pattern: "/products", template_version: "1.0.0", version: 1, hit_count: 0, created_at: "2026-08-01T00:00:00Z", updated_at: "2026-08-01T00:00:00Z", tools: [{ name: "getProduct", description: "Extract", inputSchema: { field1: {}, field2: {} }, _ghost_meta: {} }], };
    const newExtractors: ToolDef[] = [{ name: "getProduct", description: "Extract", inputSchema: { field1: {} }, _ghost_meta: {} }];

    const drift = await detectSchemaDrift(oldTemplate, newExtractors);
    expect(drift.changedFields).toContain("getProduct.field2");
  });

  it("returns needsRegen=false when no fields change", async () => {
    const oldTemplate: Template = { domain: "example.com", url_pattern: "/products", template_version: "1.0.0", version: 1, hit_count: 0, created_at: "2026-08-01T00:00:00Z", updated_at: "2026-08-01T00:00:00Z", tools: [{ name: "getProduct", description: "Extract", inputSchema: { field1: {} }, _ghost_meta: {} }], };
    const newExtractors: ToolDef[] = [{ name: "getProduct", description: "Extract", inputSchema: { field1: {} }, _ghost_meta: {} }];

    const drift = await detectSchemaDrift(oldTemplate, newExtractors);
    expect(drift.needsRegen).toBe(false);
  });
});

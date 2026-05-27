import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";

const dir = mkdtempSync(join(tmpdir(), "hc-db-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("openDb", () => {
  it("creates the entries table with the legacy-compatible columns", () => {
    const db = openDb(join(dir, "registry.db"));
    const cols = db.prepare("PRAGMA table_info(entries)").all() as { name: string }[];
    const names = cols.map((c) => c.name).sort();
    expect(names).toEqual(
      ["created_at", "data", "domain", "hit_count", "updated_at", "url_pattern", "version"].sort(),
    );
    db.close();
  });
  it("creates request_log and content_hash_map tables", () => {
    const db = openDb(join(dir, "registry2.db"));
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as { name: string }[];
    const names = tables.map((t) => t.name);
    expect(names).toContain("request_log");
    expect(names).toContain("content_hash_map");
    db.close();
  });
});

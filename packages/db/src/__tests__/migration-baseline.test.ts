import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, copyFileSync, mkdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generateDrizzleJson } from "drizzle-kit/api";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import * as schema from "../schema.js";

const migrations = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle");
const journal = JSON.parse(readFileSync(join(migrations, "meta/_journal.json"), "utf8"));

it("records the existing schema move after historical migrations", () => {
  expect(journal.entries.slice(0, 5).map((entry: { idx: number }) => entry.idx)).toEqual([0, 1, 2, 3, 4]);
  expect(journal.entries[4].tag).toBe("0004_hypercrawl_schema");
  expect(journal.entries[4].when).toBeGreaterThan(journal.entries[3].when);
});

it("keeps compact snapshots equivalent to the generated runtime schema", () => {
  const snapshots = readdirSync(join(migrations, "meta")).filter((name) => /^\d{4}_snapshot\.json$/.test(name)).sort();
  const latest = snapshots.at(-1)!;
  const raw = readFileSync(join(migrations, "meta", latest), "utf8");
  const snapshot = JSON.parse(raw);
  const generated = generateDrizzleJson(schema, snapshot.prevId);
  expect(raw.trim().split("\n")).toHaveLength(1);
  expect(snapshot).toEqual({ ...generated, id: snapshot.id });
  expect(Object.keys(JSON.parse(readFileSync(join(migrations, "meta/0004_snapshot.json"), "utf8")).tables)).toHaveLength(9);
  expect(Object.keys(snapshot.tables).every((name) => name.startsWith("hypercrawl."))).toBe(true);
});

if (!process.env.DOCKER_HOST) {
  const socket = [join(homedir(), ".colima/default/docker.sock"), join(homedir(), ".docker/run/docker.sock"), "/var/run/docker.sock"].find(existsSync);
  if (socket) {
    process.env.DOCKER_HOST = `unix://${socket}`;
    if (socket.includes(".colima")) process.env.TESTCONTAINERS_RYUK_DISABLED ??= "true";
  }
}

describe.skipIf(!process.env.DOCKER_HOST)("journal-driven schema migration", () => {
  it("moves legacy data once and preserves it when the real migrator runs again", async () => {
    const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
    const container = await new PostgreSqlContainer("postgres:16").start();
    const client = new Client({ connectionString: container.getConnectionUri() });
    const legacyDir = mkdtempSync(join(tmpdir(), "hypercrawl-legacy-journal-"));
    try {
      await client.connect();
      const bootstrap = readFileSync(join(migrations, "rls_bootstrap.sql"), "utf8");
      await client.query(bootstrap);
      mkdirSync(join(legacyDir, "meta"));
      writeFileSync(join(legacyDir, "meta/_journal.json"), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 4) }));
      for (const entry of journal.entries.slice(0, 4)) {
        copyFileSync(join(migrations, `${entry.tag}.sql`), join(legacyDir, `${entry.tag}.sql`));
      }
      const db = drizzle(client);
      await migrate(db, { migrationsFolder: legacyDir });
      await client.query("INSERT INTO public.tenants(id, name, slug) VALUES ('existing', 'Existing tenant', 'existing')");
      await migrate(db, { migrationsFolder: migrations });
      await client.query(bootstrap);
      expect((await client.query("SELECT id FROM hypercrawl.tenants")).rows).toEqual([{ id: "existing" }]);
      expect((await client.query("SELECT to_regclass('public.tenants') AS legacy")).rows).toEqual([{ legacy: null }]);
      await migrate(db, { migrationsFolder: migrations });
      expect((await client.query("SELECT id FROM hypercrawl.tenants")).rows).toEqual([{ id: "existing" }]);
      expect((await client.query("SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations")).rows).toEqual([{ count: journal.entries.length }]);
    } finally {
      await client.end();
      await container.stop();
      rmSync(legacyDir, { recursive: true, force: true });
    }
  }, 180_000);
});

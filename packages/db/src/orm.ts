/**
 * drizzle-orm, loaded through require().
 *
 * drizzle-orm ships ~250 small ES modules under a package.json with a very large
 * `exports` map. Imported as ESM under a loader (tsx), every one of those modules costs
 * a package-scope lookup that re-reads that map: ~200 ms before the first query of a
 * process (most of the MCP server's start-up after browsers were made lazy). Its
 * CommonJS build loads the same API in ~50 ms. Source files take drizzle values from
 * here (`@hypercrawl/db/orm`) instead of from "drizzle-orm"; types still come from
 * "drizzle-orm" directly, which costs nothing at run time.
 *
 * drizzle recognises its own objects by entity kind and Symbol.for keys, not by class
 * identity, so code (tests) that still imports the ESM build interoperates with this one.
 */
import { createRequire } from "node:module";
import type * as Orm from "drizzle-orm";
import type * as PgCore from "drizzle-orm/pg-core";
import type * as NodePg from "drizzle-orm/node-postgres";

// The literal require() calls keep a bundled (CommonJS) build bundling drizzle; the ESM
// sources have no require and resolve it from this file instead.
const requireHere = (id: string): unknown => createRequire(import.meta.url)(id);
const cjs = typeof require === "function";

/** drizzle-orm (the core operators and `sql`). */
export const orm = (cjs ? require("drizzle-orm") : requireHere("drizzle-orm")) as typeof Orm;

/** drizzle-orm/pg-core (table and column builders), used by the schema. */
export const pgCore = (cjs ? require("drizzle-orm/pg-core") : requireHere("drizzle-orm/pg-core")) as typeof PgCore;

let nodePg: typeof NodePg | undefined;
/** drizzle-orm/node-postgres, loaded with the first database client. */
export function nodePgDrizzle(): typeof NodePg.drizzle {
  nodePg ??= (cjs ? require("drizzle-orm/node-postgres") : requireHere("drizzle-orm/node-postgres")) as typeof NodePg;
  return nodePg.drizzle;
}

export const {
  sql,
  and,
  or,
  not,
  eq,
  ne,
  lt,
  lte,
  gt,
  gte,
  isNull,
  isNotNull,
  inArray,
  notInArray,
  asc,
  desc,
  count,
  getTableColumns,
} = orm;

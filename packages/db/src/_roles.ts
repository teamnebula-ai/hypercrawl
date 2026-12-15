/**
 * Database Roles
 *
 * Declares the two Postgres roles used by HyperCrawl, marked as
 * .existing() so Drizzle does NOT try to create or drop them during
 * `drizzle-kit generate` / `migrate`.
 *
 * The roles themselves are CREATEd by the RLS bootstrap SQL (later task),
 * which also grants permissions and installs the current_tenant_id() helper.
 *
 *   hypercrawl_service  — BYPASSRLS, used by background jobs + migrations
 *   hypercrawl_app      — RLS-constrained, used by request-scoped access
 *
 * Schema files import these symbols and pass them to pgPolicy's `to` field
 * so drizzle-kit emits `TO hypercrawl_app` in CREATE POLICY statements.
 */

import { pgCore } from "./orm";

const { pgRole } = pgCore;

/** Service role: bypasses RLS, used by background jobs + migrations. */
export const hypercrawlService = pgRole("hypercrawl_service").existing();

/** App role: RLS-constrained, used by request handlers via withTenantContext. */
export const hypercrawlApp = pgRole("hypercrawl_app").existing();

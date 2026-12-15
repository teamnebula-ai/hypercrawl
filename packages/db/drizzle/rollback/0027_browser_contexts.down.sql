-- Reverses drizzle/0027_browser_contexts.sql. Run as the migration owner, then delete
-- the 0027 row from drizzle.__drizzle_migrations (hash of the up file) so a later
-- migrate can re-apply it. Open-context leases are dropped; a server built for 0027
-- needs HYPERCRAWL_QUOTA_STORE=memory (per-replica context counting) after this.
DROP TABLE IF EXISTS "hypercrawl"."tenant_browser_contexts";

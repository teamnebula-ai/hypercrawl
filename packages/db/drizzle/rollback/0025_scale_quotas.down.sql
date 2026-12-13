-- Reverses drizzle/0025_scale_quotas.sql. Run as the migration owner, then delete
-- the 0025 row from drizzle.__drizzle_migrations (hash of the up file) so a later
-- migrate can re-apply it. Quota overrides, buckets, daily spend and session
-- ownership are dropped; the server then runs without quotas or session routing.
DROP TABLE IF EXISTS "hypercrawl"."mcp_session_owners";
DROP TABLE IF EXISTS "hypercrawl"."tenant_spend_daily";
DROP TABLE IF EXISTS "hypercrawl"."tenant_rate_buckets";
DROP TABLE IF EXISTS "hypercrawl"."tenant_quotas";

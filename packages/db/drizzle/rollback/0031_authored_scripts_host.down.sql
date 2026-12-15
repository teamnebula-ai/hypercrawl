-- Reverses drizzle/0031_authored_scripts_host.sql. Run as the migration owner, then delete the
-- 0031 row from drizzle.__drizzle_migrations (hash of the up file) so a later migrate can
-- re-apply it. Restoring the per-id constraint fails while two hosts hold the same version of
-- one script id; delete or renumber those rows first.
ALTER TABLE "hypercrawl"."authored_scripts" DROP CONSTRAINT IF EXISTS "uq_authored_scripts_tenant_script_host_version";
ALTER TABLE "hypercrawl"."authored_scripts" ADD CONSTRAINT "uq_authored_scripts_tenant_script_version" UNIQUE("tenant_id","script_id","version");

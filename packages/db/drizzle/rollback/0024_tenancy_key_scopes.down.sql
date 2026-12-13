-- Reverses drizzle/0024_tenancy_key_scopes.sql. Run as the migration owner, then
-- delete the 0023 row from drizzle.__drizzle_migrations (hash of the up file) so
-- a later migrate can re-apply it. Key scopes and OAuth key bindings are dropped:
-- every key returns to the pre-scope behavior (permissions list only).
-- Re-run rls_bootstrap.sql afterwards so column grants match the old code.
ALTER TABLE "hypercrawl"."platform_accounts" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "hypercrawl"."crawl_snapshots" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "hypercrawl"."capability_memory" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "hypercrawl"."sessions" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "hypercrawl"."request_log" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "hypercrawl"."registry_entries" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "hypercrawl"."api_keys" NO FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "hc_users_read" ON "hypercrawl"."users";
CREATE POLICY "hc_users_read" ON "hypercrawl"."users" AS PERMISSIVE FOR SELECT TO "hypercrawl_app" USING (true);
DROP INDEX IF EXISTS "hypercrawl"."idx_oauth_tokens_api_key";
ALTER TABLE "hypercrawl"."oauth_tokens" DROP CONSTRAINT IF EXISTS "oauth_tokens_api_key_id_api_keys_id_fk";
ALTER TABLE "hypercrawl"."oauth_tokens" DROP CONSTRAINT IF EXISTS "oauth_tokens_scopes_check";
ALTER TABLE "hypercrawl"."oauth_tokens" DROP COLUMN IF EXISTS "scopes";
ALTER TABLE "hypercrawl"."oauth_tokens" DROP COLUMN IF EXISTS "api_key_id";
ALTER TABLE "hypercrawl"."api_keys" DROP CONSTRAINT IF EXISTS "api_keys_scopes_check";
ALTER TABLE "hypercrawl"."api_keys" DROP COLUMN IF EXISTS "scopes";

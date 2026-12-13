-- P5 tenancy: coarse key scopes, OAuth grants bound to a key, tenant-scoped user
-- visibility, and FORCE RLS on the tables created before FORCE was standard.
-- Existing keys and grants take the full scope set, so nothing loses access.
-- Rollback: drizzle/rollback/0023_tenancy_key_scopes.down.sql
ALTER TABLE "hypercrawl"."api_keys" ADD COLUMN IF NOT EXISTS "scopes" text[] DEFAULT '{read,run,admin}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "hypercrawl"."api_keys" ADD CONSTRAINT "api_keys_scopes_check" CHECK (scopes <@ ARRAY['read','run','admin']::text[]);--> statement-breakpoint
ALTER TABLE "hypercrawl"."oauth_tokens" ADD COLUMN IF NOT EXISTS "api_key_id" uuid;--> statement-breakpoint
ALTER TABLE "hypercrawl"."oauth_tokens" ADD COLUMN IF NOT EXISTS "scopes" text[] DEFAULT '{read,run,admin}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "hypercrawl"."oauth_tokens" ADD CONSTRAINT "oauth_tokens_scopes_check" CHECK (scopes <@ ARRAY['read','run','admin']::text[]);--> statement-breakpoint
ALTER TABLE "hypercrawl"."oauth_tokens" ADD CONSTRAINT "oauth_tokens_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "hypercrawl"."api_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_oauth_tokens_api_key" ON "hypercrawl"."oauth_tokens" USING btree ("api_key_id");--> statement-breakpoint
DROP POLICY IF EXISTS "hc_users_read" ON "hypercrawl"."users";--> statement-breakpoint
CREATE POLICY "hc_users_read" ON "hypercrawl"."users" AS PERMISSIVE FOR SELECT TO "hypercrawl_app" USING (active_tenant_id = hypercrawl.current_tenant_id() OR EXISTS (SELECT 1 FROM hypercrawl.api_keys k WHERE k.user_id = users.id AND k.tenant_id = hypercrawl.current_tenant_id()));--> statement-breakpoint
ALTER TABLE "hypercrawl"."api_keys" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."registry_entries" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."request_log" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."sessions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."capability_memory" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."crawl_snapshots" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."platform_accounts" FORCE ROW LEVEL SECURITY;

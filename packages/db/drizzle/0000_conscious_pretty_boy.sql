-- Create the schema and the two roles before anything references them.
--
-- The schema: HyperCrawl runs embedded inside a host application's database
-- (EngageMate). Creating these tables in `public` collides with ordinary
-- application names, and `CREATE TABLE IF NOT EXISTS` makes that collision
-- silent rather than fatal - the migration skips the create and HyperCrawl
-- then reads and writes the host's table.
--
-- The roles: the CREATE POLICY statements below say `TO hypercrawl_app`, so
-- the role must exist before this migration runs. The RLS bootstrap also
-- creates them, but it is documented to run AFTER the migrations because its
-- column REVOKEs need the columns to exist. That left a fresh database unable
-- to apply migration 0000 at all. Both role definitions are idempotent, so
-- defining them in both places is safe.
CREATE SCHEMA IF NOT EXISTS "hypercrawl";--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hypercrawl_service') THEN
    CREATE ROLE hypercrawl_service NOLOGIN BYPASSRLS;
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hypercrawl_app') THEN
    CREATE ROLE hypercrawl_app NOLOGIN NOINHERIT;
  END IF;
END $$;--> statement-breakpoint
-- current_tenant_id() must exist before the CREATE POLICY statements below,
-- which call it in their USING clauses. The RLS bootstrap defines it too, and
-- runs later; CREATE OR REPLACE means defining it twice is harmless.
CREATE OR REPLACE FUNCTION current_tenant_id()
  RETURNS text
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = hypercrawl
AS $$
  SELECT NULLIF(current_setting('app.current_tenant_id', true), '')
$$;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hypercrawl"."api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key_hash" text NOT NULL,
	"tenant_id" text NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"permissions" jsonb DEFAULT '[]'::jsonb,
	"last_used_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_keys_key_hash_unique" UNIQUE("key_hash")
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."api_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hypercrawl"."registry_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"domain" text NOT NULL,
	"url_pattern" text NOT NULL,
	"data" jsonb NOT NULL,
	"hit_count" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_registry_entries_tenant_domain_pattern" UNIQUE("tenant_id","domain","url_pattern")
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."registry_entries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hypercrawl"."request_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"ts" timestamp with time zone DEFAULT now() NOT NULL,
	"domain" text NOT NULL,
	"status" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."request_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hypercrawl"."sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"domain" text NOT NULL,
	"storage_state_encrypted" "bytea" NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_sessions_tenant_domain" UNIQUE("tenant_id","domain")
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hypercrawl"."tenants" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "tenants_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."tenants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hypercrawl"."users" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"image_url" text,
	"active_tenant_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."users" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "hypercrawl"."api_keys" ADD CONSTRAINT "api_keys_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "hypercrawl"."api_keys" ADD CONSTRAINT "api_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hypercrawl"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "hypercrawl"."registry_entries" ADD CONSTRAINT "registry_entries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "hypercrawl"."request_log" ADD CONSTRAINT "request_log_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "hypercrawl"."sessions" ADD CONSTRAINT "sessions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_registry_entries_tenant_domain" ON "hypercrawl"."registry_entries" USING btree ("tenant_id","domain");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_registry_entries_tenant_hits" ON "hypercrawl"."registry_entries" USING btree ("tenant_id","hit_count" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_request_log_tenant_ts" ON "hypercrawl"."request_log" USING btree ("tenant_id","ts");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_tenants_slug" ON "hypercrawl"."tenants" USING btree ("slug");--> statement-breakpoint
CREATE POLICY "hc_api_keys" ON "hypercrawl"."api_keys" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());--> statement-breakpoint
CREATE POLICY "hc_registry_entries" ON "hypercrawl"."registry_entries" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());--> statement-breakpoint
CREATE POLICY "hc_request_log" ON "hypercrawl"."request_log" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());--> statement-breakpoint
CREATE POLICY "hc_sessions" ON "hypercrawl"."sessions" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());--> statement-breakpoint
CREATE POLICY "hc_tenants" ON "hypercrawl"."tenants" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (id = current_tenant_id()) WITH CHECK (id = current_tenant_id());--> statement-breakpoint
CREATE POLICY "hc_users_read" ON "hypercrawl"."users" AS PERMISSIVE FOR SELECT TO "hypercrawl_app" USING (true);
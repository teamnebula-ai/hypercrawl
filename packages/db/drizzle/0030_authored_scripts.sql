-- Phase 8 C3: authored action scripts (@hypercrawl/scripts). One row per version of a
-- script a tenant authored or a run healed; the full Script (steps, selectors, page
-- fingerprints) is in "script". The latest version runs; earlier versions stay for
-- rollback. Tenant-scoped with FORCE RLS like every tenant table.
-- Rollback: drizzle/rollback/0030_authored_scripts.down.sql
CREATE TABLE "hypercrawl"."authored_scripts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"script_id" text NOT NULL,
	"version" integer NOT NULL,
	"host" text NOT NULL,
	"script" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_authored_scripts_tenant_script_version" UNIQUE("tenant_id","script_id","version"),
	CONSTRAINT "authored_scripts_version_positive" CHECK (version > 0)
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."authored_scripts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."authored_scripts" ADD CONSTRAINT "authored_scripts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "hc_authored_scripts" ON "hypercrawl"."authored_scripts" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());--> statement-breakpoint
ALTER TABLE "hypercrawl"."authored_scripts" FORCE ROW LEVEL SECURITY;

-- Add the namespaced helper after the legacy migrations have used public.current_tenant_id().
CREATE OR REPLACE FUNCTION hypercrawl.current_tenant_id()
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog
AS $$ SELECT NULLIF(current_setting('app.current_tenant_id', true), '') $$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION hypercrawl.current_tenant_id() TO hypercrawl_app, hypercrawl_service;
--> statement-breakpoint
CREATE TABLE "hypercrawl"."runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"kind" text NOT NULL,
	"input" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"dataset_id" uuid,
	"cost_usd" double precision DEFAULT 0 NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone,
	"claim_token" uuid,
	"claim_expires_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_runs_tenant_id" UNIQUE("tenant_id","id")
);

--> statement-breakpoint
ALTER TABLE "hypercrawl"."runs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."runs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."runs" ADD CONSTRAINT "runs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "idx_runs_status_created" ON "hypercrawl"."runs" USING btree ("status","created_at");
--> statement-breakpoint
CREATE INDEX "idx_runs_expired_claims" ON "hypercrawl"."runs" USING btree ("claim_expires_at","created_at") WHERE status = 'running';
--> statement-breakpoint
CREATE INDEX "idx_runs_tenant_created" ON "hypercrawl"."runs" USING btree ("tenant_id","created_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE POLICY "hc_runs" ON "hypercrawl"."runs" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());
--> statement-breakpoint
-- Rebind the closed set of existing tenant policies without replacing historical SQL.
DO $$
DECLARE
  table_name text;
  tenant_column text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'api_keys', 'capability_memory', 'crawl_snapshots', 'platform_accounts',
    'registry_entries', 'request_log', 'sessions', 'tenants'
  ] LOOP
    tenant_column := CASE WHEN table_name = 'tenants' THEN 'id' ELSE 'tenant_id' END;
    EXECUTE format(
      'ALTER POLICY %I ON hypercrawl.%I TO hypercrawl_app USING (%I = hypercrawl.current_tenant_id()) WITH CHECK (%I = hypercrawl.current_tenant_id())',
      'hc_' || table_name, table_name, tenant_column, tenant_column
    );
  END LOOP;
END $$;

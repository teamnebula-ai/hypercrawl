-- Phase 3 Q1 scale and quotas: per-tenant quota overrides, the shared requests/minute
-- token bucket, synchronous spend per UTC day, and the replica that owns each live
-- MCP browser session. Every table is tenant-scoped with FORCE RLS.
-- Rollback: drizzle/rollback/0026_scale_quotas.down.sql
CREATE TABLE "hypercrawl"."mcp_session_owners" (
	"session_id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"owner_url" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."mcp_session_owners" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "hypercrawl"."tenant_quotas" (
	"tenant_id" text PRIMARY KEY NOT NULL,
	"requests_per_minute" integer,
	"burst" integer,
	"max_browser_contexts" integer,
	"usd_per_day" double precision,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_quotas_nonnegative" CHECK (coalesce(requests_per_minute, 0) >= 0 AND coalesce(burst, 0) >= 0 AND coalesce(max_browser_contexts, 0) >= 0 AND coalesce(usd_per_day, 0) >= 0)
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."tenant_quotas" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "hypercrawl"."tenant_rate_buckets" (
	"tenant_id" text PRIMARY KEY NOT NULL,
	"tokens" double precision NOT NULL,
	"refilled_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."tenant_rate_buckets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "hypercrawl"."tenant_spend_daily" (
	"tenant_id" text NOT NULL,
	"day" date NOT NULL,
	"usd" double precision DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_spend_daily_pk" PRIMARY KEY("tenant_id","day"),
	CONSTRAINT "tenant_spend_daily_nonnegative" CHECK (usd >= 0)
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."tenant_spend_daily" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."mcp_session_owners" ADD CONSTRAINT "mcp_session_owners_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hypercrawl"."tenant_quotas" ADD CONSTRAINT "tenant_quotas_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hypercrawl"."tenant_rate_buckets" ADD CONSTRAINT "tenant_rate_buckets_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hypercrawl"."tenant_spend_daily" ADD CONSTRAINT "tenant_spend_daily_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_mcp_session_owners_expires" ON "hypercrawl"."mcp_session_owners" USING btree ("expires_at");--> statement-breakpoint
CREATE POLICY "hc_mcp_session_owners" ON "hypercrawl"."mcp_session_owners" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());--> statement-breakpoint
CREATE POLICY "hc_tenant_quotas" ON "hypercrawl"."tenant_quotas" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());--> statement-breakpoint
CREATE POLICY "hc_tenant_rate_buckets" ON "hypercrawl"."tenant_rate_buckets" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());--> statement-breakpoint
CREATE POLICY "hc_tenant_spend_daily" ON "hypercrawl"."tenant_spend_daily" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());--> statement-breakpoint
ALTER TABLE "hypercrawl"."mcp_session_owners" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."tenant_quotas" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."tenant_rate_buckets" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."tenant_spend_daily" FORCE ROW LEVEL SECURITY;

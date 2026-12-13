-- Q2 account-pool leasing: one lease/health row per platform account (expiring
-- lease + heartbeat, LRU stamp, hourly/daily budget windows, block strikes for
-- exponential cooldown, re-auth flag). Tenant-scoped RLS, FORCE like every tenant table.
-- Rollback: drizzle/rollback/0026_account_leases.down.sql
CREATE TABLE "hypercrawl"."account_leases" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"lease_id" uuid,
	"holder" text,
	"purpose" text,
	"leased_at" timestamp with time zone,
	"heartbeat_at" timestamp with time zone,
	"lease_expires_at" timestamp with time zone,
	"last_leased_at" timestamp with time zone,
	"hour_window_start" timestamp with time zone,
	"hour_count" integer DEFAULT 0 NOT NULL,
	"day_window_start" timestamp with time zone,
	"day_count" integer DEFAULT 0 NOT NULL,
	"strikes" integer DEFAULT 0 NOT NULL,
	"last_block_reason" text,
	"reauth_required" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."account_leases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."account_leases" ADD CONSTRAINT "account_leases_account_id_platform_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "hypercrawl"."platform_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hypercrawl"."account_leases" ADD CONSTRAINT "account_leases_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_account_leases_tenant" ON "hypercrawl"."account_leases" USING btree ("tenant_id","lease_expires_at");--> statement-breakpoint
CREATE POLICY "hc_account_leases" ON "hypercrawl"."account_leases" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());--> statement-breakpoint
ALTER TABLE "hypercrawl"."account_leases" FORCE ROW LEVEL SECURITY;

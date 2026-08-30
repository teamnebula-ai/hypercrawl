CREATE TABLE "hypercrawl"."platform_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"platform" text NOT NULL,
	"label" text NOT NULL,
	"storage_state_encrypted" "bytea" NOT NULL,
	"proxy_url" text,
	"health" text DEFAULT 'unverified' NOT NULL,
	"ban_count" integer DEFAULT 0 NOT NULL,
	"last_ok_at" timestamp with time zone,
	"cooldown_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_platform_accounts_tenant_platform_label" UNIQUE("tenant_id","platform","label")
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."platform_accounts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."platform_accounts" ADD CONSTRAINT "platform_accounts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_platform_accounts_selection" ON "hypercrawl"."platform_accounts" USING btree ("tenant_id","platform","health");--> statement-breakpoint
CREATE POLICY "hc_platform_accounts" ON "hypercrawl"."platform_accounts" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());
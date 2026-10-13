CREATE TABLE "hypercrawl"."instagram_action_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"account_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"code" text,
	"response" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_instagram_action_receipts_tenant_key" UNIQUE("tenant_id","idempotency_key")
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."instagram_action_receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."instagram_action_receipts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."instagram_action_receipts" ADD CONSTRAINT "instagram_action_receipts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hypercrawl"."instagram_action_receipts" ADD CONSTRAINT "instagram_action_receipts_account_id_platform_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "hypercrawl"."platform_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_instagram_action_receipts_account_day" ON "hypercrawl"."instagram_action_receipts" USING btree ("tenant_id","account_id","created_at");--> statement-breakpoint
CREATE POLICY "hc_instagram_action_receipts" ON "hypercrawl"."instagram_action_receipts" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());
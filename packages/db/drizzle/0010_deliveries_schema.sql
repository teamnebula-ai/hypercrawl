CREATE TABLE "hypercrawl"."webhook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"webhook_id" uuid NOT NULL
);

--> statement-breakpoint
ALTER TABLE "hypercrawl"."webhook_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."webhook_deliveries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."webhook_deliveries" ADD CONSTRAINT "deliveries_tenant_webhook_fk" FOREIGN KEY ("tenant_id","webhook_id") REFERENCES "hypercrawl"."webhooks"("tenant_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE POLICY "hc_webhook_deliveries" ON "hypercrawl"."webhook_deliveries" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());

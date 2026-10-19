ALTER TABLE "hypercrawl"."webhook_deliveries" ADD COLUMN "run_id" uuid;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."webhook_deliveries" ADD CONSTRAINT "deliveries_tenant_run_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "hypercrawl"."runs"("tenant_id","id") ON DELETE cascade ON UPDATE no action;

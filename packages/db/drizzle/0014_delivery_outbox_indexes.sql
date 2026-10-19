CREATE INDEX "idx_webhook_deliveries_status_next" ON "hypercrawl"."webhook_deliveries" USING btree ("status","next_attempt_at");
--> statement-breakpoint
ALTER TABLE "hypercrawl"."webhook_deliveries" ADD CONSTRAINT "uq_webhook_deliveries_webhook_run" UNIQUE("webhook_id","run_id");

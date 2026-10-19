ALTER TABLE "hypercrawl"."webhook_deliveries" ADD COLUMN "claim_token" uuid;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."webhook_deliveries" ADD COLUMN "claim_expires_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX "idx_webhook_deliveries_expired_claims" ON "hypercrawl"."webhook_deliveries" USING btree ("claim_expires_at") WHERE status = 'processing';

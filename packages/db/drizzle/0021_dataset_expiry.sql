ALTER TABLE "hypercrawl"."datasets" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "idx_datasets_expires_at" ON "hypercrawl"."datasets" USING btree ("expires_at") WHERE expires_at IS NOT NULL;

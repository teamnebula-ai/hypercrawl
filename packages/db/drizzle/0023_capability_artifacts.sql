ALTER TABLE "hypercrawl"."capability_memory" ADD COLUMN "artifact" jsonb;--> statement-breakpoint
ALTER TABLE "hypercrawl"."capability_memory" ADD COLUMN "last_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hypercrawl"."capability_memory" ADD COLUMN "last_verify_ok" boolean;
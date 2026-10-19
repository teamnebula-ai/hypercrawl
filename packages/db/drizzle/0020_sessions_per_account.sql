ALTER TABLE "hypercrawl"."sessions" DROP CONSTRAINT "uq_sessions_tenant_domain";--> statement-breakpoint
ALTER TABLE "hypercrawl"."sessions" ADD COLUMN "account" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "hypercrawl"."sessions" ADD COLUMN "failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hypercrawl"."sessions" ADD CONSTRAINT "uq_sessions_tenant_domain_account" UNIQUE("tenant_id","domain","account");
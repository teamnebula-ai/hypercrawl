ALTER TABLE "hypercrawl"."webhook_deliveries" ADD COLUMN "status" text DEFAULT 'pending' NOT NULL;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."webhook_deliveries" ADD COLUMN "attempt" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."webhook_deliveries" ADD COLUMN "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."webhook_deliveries" ADD COLUMN "response_status" integer;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."webhook_deliveries" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;

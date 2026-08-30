CREATE TABLE "hypercrawl"."crawl_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"stream_key" text NOT NULL,
	"intent" text NOT NULL,
	"seed_url" text NOT NULL,
	"hashes" jsonb NOT NULL,
	"page_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_crawl_snapshots_tenant_stream" UNIQUE("tenant_id","stream_key")
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."crawl_snapshots" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."crawl_snapshots" ADD CONSTRAINT "crawl_snapshots_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "hc_crawl_snapshots" ON "hypercrawl"."crawl_snapshots" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());
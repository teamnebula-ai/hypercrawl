CREATE TABLE IF NOT EXISTS "hypercrawl"."capability_memory" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"domain" text NOT NULL,
	"page_type" text NOT NULL,
	"tier" integer NOT NULL,
	"success_count" integer DEFAULT 0 NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"total_cost_usd" double precision DEFAULT 0 NOT NULL,
	"last_outcome_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_success_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_capability_memory_tenant_domain_pagetype_tier" UNIQUE("tenant_id","domain","page_type","tier")
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."capability_memory" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "hypercrawl"."capability_memory" ADD CONSTRAINT "capability_memory_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_capability_memory_tenant_domain_pagetype" ON "hypercrawl"."capability_memory" USING btree ("tenant_id","domain","page_type");--> statement-breakpoint
CREATE POLICY "hc_capability_memory" ON "hypercrawl"."capability_memory" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());
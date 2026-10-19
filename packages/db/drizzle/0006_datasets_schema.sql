CREATE TABLE "hypercrawl"."datasets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"run_id" uuid NOT NULL,
	"item_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_datasets_tenant_id" UNIQUE("tenant_id","id"),
	CONSTRAINT "uq_datasets_run" UNIQUE("run_id")
);

--> statement-breakpoint
ALTER TABLE "hypercrawl"."datasets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."datasets" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."datasets" ADD CONSTRAINT "datasets_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."datasets" ADD CONSTRAINT "datasets_tenant_run_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "hypercrawl"."runs"("tenant_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "idx_datasets_tenant_created" ON "hypercrawl"."datasets" USING btree ("tenant_id","created_at" DESC NULLS LAST);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."runs" ADD CONSTRAINT "runs_tenant_dataset_fk" FOREIGN KEY ("tenant_id","dataset_id") REFERENCES "hypercrawl"."datasets"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE POLICY "hc_datasets" ON "hypercrawl"."datasets" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());

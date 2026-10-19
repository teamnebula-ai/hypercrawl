CREATE TABLE "hypercrawl"."dataset_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"dataset_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_dataset_items_dataset_seq" UNIQUE("dataset_id","seq")
);

--> statement-breakpoint
ALTER TABLE "hypercrawl"."dataset_items" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."dataset_items" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."dataset_items" ADD CONSTRAINT "dataset_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."dataset_items" ADD CONSTRAINT "dataset_items_tenant_dataset_fk" FOREIGN KEY ("tenant_id","dataset_id") REFERENCES "hypercrawl"."datasets"("tenant_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "idx_dataset_items_dataset_seq" ON "hypercrawl"."dataset_items" USING btree ("dataset_id","seq");
--> statement-breakpoint
CREATE POLICY "hc_dataset_items" ON "hypercrawl"."dataset_items" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());

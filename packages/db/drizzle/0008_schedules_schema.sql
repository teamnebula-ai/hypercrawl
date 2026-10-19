CREATE TABLE "hypercrawl"."schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"cron" text NOT NULL,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"run_kind" text NOT NULL,
	"run_input" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"next_run_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);

--> statement-breakpoint
ALTER TABLE "hypercrawl"."schedules" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."schedules" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."schedules" ADD CONSTRAINT "schedules_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "idx_schedules_enabled_next" ON "hypercrawl"."schedules" USING btree ("enabled","next_run_at");
--> statement-breakpoint
CREATE INDEX "idx_schedules_tenant_created" ON "hypercrawl"."schedules" USING btree ("tenant_id","created_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE POLICY "hc_schedules" ON "hypercrawl"."schedules" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());

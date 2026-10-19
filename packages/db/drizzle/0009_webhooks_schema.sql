CREATE TABLE "hypercrawl"."webhooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"event" text NOT NULL,
	"url" text NOT NULL,
	"secret" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_webhooks_tenant_id" UNIQUE("tenant_id","id")
);

--> statement-breakpoint
ALTER TABLE "hypercrawl"."webhooks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."webhooks" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "hypercrawl"."webhooks" ADD CONSTRAINT "webhooks_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "idx_webhooks_tenant_event" ON "hypercrawl"."webhooks" USING btree ("tenant_id","event");
--> statement-breakpoint
CREATE INDEX "idx_webhooks_tenant_created" ON "hypercrawl"."webhooks" USING btree ("tenant_id","created_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE POLICY "hc_webhooks" ON "hypercrawl"."webhooks" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());

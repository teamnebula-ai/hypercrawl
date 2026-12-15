-- Phase 7 P7.3: idempotency receipts for script actions (@hypercrawl/scripts). The
-- runtime claims (tenant_id, idempotency_key) right before a script's first
-- irreversible step and settles the row afterwards; a repeat key returns the row
-- instead of acting twice. Tenant-scoped with FORCE RLS like every tenant table.
-- Rollback: drizzle/rollback/0028_script_action_receipts.down.sql
CREATE TABLE "hypercrawl"."script_action_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"script_id" text NOT NULL,
	"script_version" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_script_action_receipts_tenant_key" UNIQUE("tenant_id","idempotency_key"),
	CONSTRAINT "script_action_receipts_status" CHECK (status IN ('pending', 'succeeded', 'unverified', 'in_doubt'))
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."script_action_receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."script_action_receipts" ADD CONSTRAINT "script_action_receipts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "hc_script_action_receipts" ON "hypercrawl"."script_action_receipts" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());--> statement-breakpoint
ALTER TABLE "hypercrawl"."script_action_receipts" FORCE ROW LEVEL SECURITY;

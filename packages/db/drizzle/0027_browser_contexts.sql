-- Phase 4 R5: per-tenant browser-context leases shared by every replica. Each open
-- context (render, session, agent, apply, account browser) is one row its replica
-- renews; a crashed replica's rows stop counting once expires_at (database clock)
-- passes. Tenant-scoped with FORCE RLS like every tenant table.
-- Rollback: drizzle/rollback/0027_browser_contexts.down.sql
CREATE TABLE "hypercrawl"."tenant_browser_contexts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"replica" text NOT NULL,
	"kind" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_browser_contexts_kind" CHECK (kind IN ('render', 'session', 'agent', 'apply', 'account'))
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."tenant_browser_contexts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."tenant_browser_contexts" ADD CONSTRAINT "tenant_browser_contexts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_tenant_browser_contexts_live" ON "hypercrawl"."tenant_browser_contexts" USING btree ("tenant_id","expires_at");--> statement-breakpoint
CREATE POLICY "hc_tenant_browser_contexts" ON "hypercrawl"."tenant_browser_contexts" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());--> statement-breakpoint
ALTER TABLE "hypercrawl"."tenant_browser_contexts" FORCE ROW LEVEL SECURITY;

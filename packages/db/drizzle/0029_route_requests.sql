-- Phase 7 P7.5: the router request log (@hypercrawl/router). One row per routed
-- request: features (host, path template, intent, auth state, page class, UTC
-- hour), the candidate script/route, outcome + failure kind, latency and dollars
-- (proxy bytes priced at HYPERCRAWL_PROXY_USD_PER_GB plus model spend).
-- Tenant-scoped with FORCE RLS like every tenant table.
-- Rollback: drizzle/rollback/0029_route_requests.down.sql
CREATE TABLE "hypercrawl"."route_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"host" text NOT NULL,
	"path_template" text NOT NULL,
	"intent" text NOT NULL,
	"auth_state" text NOT NULL,
	"page_class" text,
	"hour" integer NOT NULL,
	"candidate_id" text NOT NULL,
	"outcome" text NOT NULL,
	"failure_kind" text,
	"latency_ms" integer NOT NULL,
	"proxy_bytes" bigint DEFAULT 0 NOT NULL,
	"proxy_usd" double precision DEFAULT 0 NOT NULL,
	"model_usd" double precision DEFAULT 0 NOT NULL,
	"usd" double precision DEFAULT 0 NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "route_requests_outcome" CHECK (outcome IN ('success', 'fail', 'needs_reauthoring')),
	CONSTRAINT "route_requests_auth_state" CHECK (auth_state IN ('anonymous', 'session', 'account', 'unknown')),
	CONSTRAINT "route_requests_hour" CHECK (hour BETWEEN 0 AND 23),
	CONSTRAINT "route_requests_nonnegative" CHECK (latency_ms >= 0 AND proxy_bytes >= 0 AND proxy_usd >= 0 AND model_usd >= 0 AND usd >= 0)
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."route_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."route_requests" ADD CONSTRAINT "route_requests_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_route_requests_key" ON "hypercrawl"."route_requests" USING btree ("tenant_id","host","path_template","intent","candidate_id","created_at");--> statement-breakpoint
CREATE POLICY "hc_route_requests" ON "hypercrawl"."route_requests" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());--> statement-breakpoint
ALTER TABLE "hypercrawl"."route_requests" FORCE ROW LEVEL SECURITY;

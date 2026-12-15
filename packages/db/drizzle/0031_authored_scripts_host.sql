-- Phase 8 S3 (C3 follow-up): authored scripts keep one version line per host. Authoring the
-- same script id on a second site used to take the next version of the id and so replace the
-- version the first site ran. Versions are now unique per (tenant, script, host); existing rows
-- keep their numbers. Rollback: drizzle/rollback/0031_authored_scripts_host.down.sql
ALTER TABLE "hypercrawl"."authored_scripts" DROP CONSTRAINT "uq_authored_scripts_tenant_script_version";--> statement-breakpoint
ALTER TABLE "hypercrawl"."authored_scripts" ADD CONSTRAINT "uq_authored_scripts_tenant_script_host_version" UNIQUE("tenant_id","script_id","host","version");

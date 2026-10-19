CREATE TABLE "hypercrawl"."oauth_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"user_id" text NOT NULL,
	"client_id" text NOT NULL,
	"resource" text NOT NULL,
	"family_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"token_hash" text NOT NULL,
	"code_challenge" text,
	"redirect_uri" text,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_tokens_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "oauth_tokens_kind_check" CHECK (kind IN ('code', 'access', 'refresh'))
);
--> statement-breakpoint
ALTER TABLE "hypercrawl"."oauth_tokens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."oauth_tokens" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hypercrawl"."oauth_tokens" ADD CONSTRAINT "oauth_tokens_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "hypercrawl"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hypercrawl"."oauth_tokens" ADD CONSTRAINT "oauth_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "hypercrawl"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_oauth_tokens_tenant_family" ON "hypercrawl"."oauth_tokens" USING btree ("tenant_id","family_id");--> statement-breakpoint
CREATE POLICY "hc_oauth_tokens" ON "hypercrawl"."oauth_tokens" AS PERMISSIVE FOR ALL TO "hypercrawl_app" USING (tenant_id = hypercrawl.current_tenant_id()) WITH CHECK (tenant_id = hypercrawl.current_tenant_id());
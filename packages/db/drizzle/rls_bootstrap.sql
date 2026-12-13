-- =============================================================================
-- HyperCrawl — RLS Bootstrap
-- =============================================================================
-- Run per environment: npm run db:rls-bootstrap --workspace @hypercrawl/db
-- Idempotent — safe to re-run.
--
-- This script sets up everything Drizzle cannot manage directly in its
-- schema files:
--
--   1. Roles     hypercrawl_service (BYPASSRLS) + hypercrawl_app (RLS-bound)
--   2. Grants    privileges on existing + future tables / sequences
--   3. Helper    current_tenant_id() reads app.current_tenant_id session var
--   4. Revokes   key/token hashes, webhook signing secrets, legacy plaintext exits
--
-- The ENABLE RLS statements and CREATE POLICY statements live in the Drizzle
-- schema (src/schema.ts) via pgPolicy() and .enableRLS(); they are emitted by
-- the generated migration (drizzle/0000_*.sql).
--
-- WHY the split:
--   - drizzle-kit owns table DDL and policy DDL.
--   - This script owns role DDL (roles are cluster-level, not schema-level)
--     plus the GUC helper and column REVOKEs Drizzle can't express.
--
-- ORDER for a fresh dedicated HyperCrawl database, from the repo root:
--   npm run db:rls-bootstrap --workspace @hypercrawl/db
--   npm run db:migrate --workspace @hypercrawl/db
--   npm run db:rls-bootstrap --workspace @hypercrawl/db
-- First pass supplies roles + helper required by migration policies. Drizzle's
-- journal includes 0004, which moves tables into `hypercrawl`.
-- The second bootstrap supplies grants and credential-column restrictions.
-- Historical migrations can reuse host public tables; use a dedicated database
-- for this sequence. See README before integrating with an occupied host DB.
-- =============================================================================


-- =============================================================================
-- 1.  ROLES
-- =============================================================================

-- The grants further down target SCHEMA hypercrawl, so this file must not assume
-- the migrations have already run. They have not, in at least one real caller:
-- the registry test helper applies bootstrap -> migrations -> bootstrap, so the
-- FIRST bootstrap met a database where nothing had created the schema and died
-- with 'schema "hypercrawl" does not exist', taking eleven Postgres-backed test
-- files with it. Declaring the precondition here is idempotent and makes this
-- file self-sufficient in any order.
CREATE SCHEMA IF NOT EXISTS hypercrawl;


-- Service role — BYPASSRLS, used by background jobs + migrations.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hypercrawl_service') THEN
    CREATE ROLE hypercrawl_service NOLOGIN BYPASSRLS;
  END IF;
END $$;

-- App role — constrained by RLS, used by request-scoped handlers.
-- NOINHERIT so it never silently picks up privileges of a parent role.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'hypercrawl_app') THEN
    CREATE ROLE hypercrawl_app NOLOGIN NOINHERIT;
  END IF;
END $$;

-- Existing canonical roles must enforce the same boundary as fresh roles.
-- Reject drift before grants; do not change the operator's role attributes or
-- memberships. The dedicated provisioning helpers apply the same checks.
DO $$ BEGIN
  IF EXISTS (
    SELECT FROM pg_roles
    WHERE rolname IN ('hypercrawl_service', 'hypercrawl_app') AND
      (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication
        OR rolbypassrls <> (rolname = 'hypercrawl_service')
        OR (rolname = 'hypercrawl_app' AND rolinherit))
  ) OR EXISTS (
    SELECT FROM pg_auth_members m JOIN pg_roles u ON u.oid = m.member
    WHERE u.rolname IN ('hypercrawl_service', 'hypercrawl_app')
  ) THEN
    RAISE EXCEPTION 'Canonical database roles have unexpected privileges';
  END IF;
END $$;


-- =============================================================================
-- 2.  GRANTS
-- =============================================================================
--
-- SCOPED TO THE `hypercrawl` SCHEMA, DELIBERATELY. These grants used to target
-- `public`. That was safe while HyperCrawl owned its database outright, but
-- HyperCrawl now runs embedded in a host application's database (EngageMate),
-- where `GRANT ... ON ALL TABLES IN SCHEMA public` would hand the HyperCrawl
-- roles full SELECT/INSERT/UPDATE/DELETE on every table the HOST owns — and
-- the ALTER DEFAULT PRIVILEGES below would extend that to every table the host
-- creates in future. Keep these schema-qualified.

GRANT USAGE ON SCHEMA hypercrawl TO hypercrawl_service, hypercrawl_app;

-- Current tables
GRANT SELECT, INSERT, UPDATE, DELETE
  ON ALL TABLES IN SCHEMA hypercrawl
  TO hypercrawl_service, hypercrawl_app;

GRANT USAGE, SELECT
  ON ALL SEQUENCES IN SCHEMA hypercrawl
  TO hypercrawl_service, hypercrawl_app;

-- Future tables (created by later migrations after this script runs)
ALTER DEFAULT PRIVILEGES IN SCHEMA hypercrawl
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES
  TO hypercrawl_service, hypercrawl_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA hypercrawl
  GRANT USAGE, SELECT ON SEQUENCES
  TO hypercrawl_service, hypercrawl_app;


-- =============================================================================
-- 3.  TENANT CONTEXT HELPER
-- =============================================================================
-- Returns the tenant ID from the current transaction's session config, or NULL
-- if not set. NULL causes tenant_id = current_tenant_id() to evaluate to NULL
-- (treated as false in WHERE clauses), so hypercrawl_app sees zero rows when no
-- tenant context is active. Fail-closed, not fail-open.

CREATE OR REPLACE FUNCTION current_tenant_id()
  RETURNS text
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = hypercrawl
AS $$
  SELECT NULLIF(current_setting('app.current_tenant_id', true), '')
$$;

GRANT EXECUTE ON FUNCTION current_tenant_id() TO hypercrawl_service, hypercrawl_app;


-- =============================================================================
-- 4.  CREDENTIAL COLUMN REVOKES
-- =============================================================================
-- RLS policies let hypercrawl_app see rows belonging to the current tenant —
-- but we don't want the app role to read raw ciphertext, key hashes or signing secrets even
-- within its own tenant. Decryption / comparison happens in the service layer
-- (which uses the BYPASSRLS hypercrawl_service role).
--
-- IMPORTANT Postgres semantics: a TABLE-level `GRANT SELECT` covers every
-- column, and a subsequent column-level `REVOKE SELECT (col)` is INEFFECTIVE
-- while the table-level grant stands. To make a single column unreadable, the
-- role must hold *column-level* SELECT on the other columns and NOT hold
-- table-level SELECT. So for each sensitive table we:
--   1. REVOKE the broad table-level SELECT granted in section 2,
--   2. REVOKE any older explicit SELECT grant on the sensitive column, then
--   3. GRANT column-level SELECT on every other column.
-- INSERT/UPDATE/DELETE table grants are left untouched.
--
-- fn_grant_select_except() rebuilds the column grant idempotently, so this is
-- safe to re-run and resilient to columns being added to these tables later.

-- One table can hide several columns (VARIADIC). The old one-column signature
-- is dropped so a two-argument call cannot resolve to it instead.
DROP FUNCTION IF EXISTS fn_grant_select_except(text, text);
CREATE OR REPLACE FUNCTION fn_grant_select_except(
  p_table  text,
  VARIADIC p_except text[]
) RETURNS void
  LANGUAGE plpgsql
  SET search_path = hypercrawl
AS $$
DECLARE
  col_list text;
  present  text[];
  col      text;
BEGIN
  -- Hide the sensitive columns that exist now; a column a later migration adds
  -- is picked up when the bootstrap runs again after it.
  SELECT array_agg(column_name::text)
    INTO present
    FROM information_schema.columns
   WHERE table_schema = 'hypercrawl' AND table_name = p_table AND column_name = ANY (p_except);
  IF present IS NULL THEN
    RETURN; -- table/columns not present yet — nothing to do
  END IF;

  -- Drop the table-wide SELECT so the column grant becomes authoritative.
  EXECUTE format('REVOKE SELECT ON %I FROM hypercrawl_app', p_table);
  FOREACH col IN ARRAY present LOOP
    EXECUTE format('REVOKE SELECT (%I) ON %I FROM hypercrawl_app', col, p_table);
  END LOOP;

  -- 'hypercrawl', NOT 'public'. This lookup was missed when the tables moved
  -- schema, and the consequence was silent and total: the REVOKE above still
  -- ran, the column query then matched nothing, col_list came back NULL, and
  -- the re-GRANT was skipped -- so hypercrawl_app lost SELECT on api_keys,
  -- sessions and platform_accounts outright instead of losing one column.
  SELECT string_agg(quote_ident(column_name), ', ')
    INTO col_list
    FROM information_schema.columns
   WHERE table_schema = 'hypercrawl'
     AND table_name = p_table
     AND column_name <> ALL (p_except);

  IF col_list IS NOT NULL THEN
    EXECUTE format('GRANT SELECT (%s) ON %I TO hypercrawl_app', col_list, p_table);
  END IF;
END;
$$;

-- Credential CIPHERTEXT (sessions.storage_state_encrypted,
-- platform_accounts.storage_state_encrypted / proxy_url_encrypted) is readable by
-- hypercrawl_app inside its own tenant. Request handlers decrypt it under the app
-- role so they never need the BYPASSRLS service connection; the AEAD key lives
-- outside the database and every blob's AAD binds it to its tenant and record, so
-- a row read (or copied) outside that binding does not decrypt. Hashes used for
-- credential lookup, signing secrets and legacy plaintext stay service-only.
DO $$ BEGIN
  IF to_regclass('hypercrawl.sessions') IS NOT NULL THEN
    GRANT SELECT ON hypercrawl.sessions TO hypercrawl_app;
  END IF;
END $$;

-- api_keys.key_hash (sha256 of the raw key — service role only)
SELECT fn_grant_select_except('api_keys', 'key_hash');

-- The legacy plaintext exit (proxy_url) is service-only; it is backfilled into
-- proxy_url_encrypted and nulled.
SELECT fn_grant_select_except('platform_accounts', 'proxy_url');

-- webhooks.secret (delivery signing key — service role only)
SELECT fn_grant_select_except('webhooks', 'secret');

-- oauth_tokens.token_hash (sha256 of OAuth codes and tokens — service role only)
SELECT fn_grant_select_except('oauth_tokens', 'token_hash');


-- =============================================================================
-- 5.  SUMMARY
-- =============================================================================
DO $$
DECLARE
  rls_count int;
  pol_count int;
BEGIN
  SELECT COUNT(*) INTO rls_count
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'hypercrawl' AND c.relrowsecurity = true;

  SELECT COUNT(*) INTO pol_count
    FROM pg_policies
   WHERE schemaname = 'hypercrawl' AND policyname LIKE 'hc_%';

  RAISE NOTICE 'Bootstrap complete. Roles: hypercrawl_service, hypercrawl_app.';
  RAISE NOTICE '  Tables with RLS enabled: %', rls_count;
  RAISE NOTICE '  hc_%% policies present:   %', pol_count;
END $$;

-- Move HyperCrawl's tables out of `public` into a dedicated `hypercrawl`
-- schema, for databases that HyperCrawl already owns.
--
-- WHY: HyperCrawl is now embedded inside a host application's database
-- (EngageMate first). In `public` its table names collide with ordinary
-- application names — users, sessions, api_keys, tenants. Because migrations
-- 0000-0003 emit `CREATE TABLE IF NOT EXISTS`, a collision would NOT error:
-- it would skip creation and leave HyperCrawl reading and writing the host's
-- table. A dedicated schema removes that failure mode.
--
-- Hand-written, not generated: the generated form of a schema change is
-- DROP + CREATE, which would destroy the existing hypercrawl-prod data.
-- ALTER TABLE ... SET SCHEMA moves rows, indexes, constraints and RLS
-- policies intact.
--
-- SAFETY — read before editing. The move is gated on a LEGACY-OWNERSHIP
-- MARKER, not on "is there a table called users in public". A host database
-- has its own public.users; moving it would hand HyperCrawl someone else's
-- table and break the host application. `registry_entries` and
-- `capability_memory` are distinctive to HyperCrawl, so their presence in
-- public is what identifies a database HyperCrawl created before this
-- migration existed. On a host database neither exists, the marker is false,
-- and nothing in public is touched.
--
-- Idempotent: re-running finds the tables already in `hypercrawl`.

CREATE SCHEMA IF NOT EXISTS hypercrawl;

DO $$
DECLARE
  t text;
  is_legacy_hypercrawl_db boolean;
BEGIN
  -- Fresh installations create directly in hypercrawl from migration 0000.
  -- In that case, similarly named host tables in public are never legacy
  -- HyperCrawl tables and must remain untouched.
  IF EXISTS (SELECT FROM information_schema.tables
             WHERE table_schema = 'hypercrawl' AND table_name = 'registry_entries') THEN
    RAISE NOTICE 'hypercrawl: schema-qualified baseline already exists; leaving public untouched.';
    RETURN;
  END IF;

  SELECT
    EXISTS (SELECT FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = 'registry_entries')
    AND
    EXISTS (SELECT FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = 'capability_memory')
  INTO is_legacy_hypercrawl_db;

  IF NOT is_legacy_hypercrawl_db THEN
    RAISE NOTICE 'hypercrawl: public/ holds no HyperCrawl-owned tables; leaving it untouched.';
    RETURN;
  END IF;

  FOREACH t IN ARRAY ARRAY[
    'tenants',
    'users',
    'api_keys',
    'registry_entries',
    'request_log',
    'sessions',
    'capability_memory',
    'crawl_snapshots',
    'platform_accounts'
  ] LOOP
    IF EXISTS (
      SELECT FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = t
    ) AND NOT EXISTS (
      SELECT FROM information_schema.tables
      WHERE table_schema = 'hypercrawl' AND table_name = t
    ) THEN
      EXECUTE format('ALTER TABLE public.%I SET SCHEMA hypercrawl', t);
      RAISE NOTICE 'hypercrawl: moved public.% -> hypercrawl.%', t, t;
    END IF;
  END LOOP;
END $$;

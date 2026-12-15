-- Reverses drizzle/0030_authored_scripts.sql. Run as the migration owner, then delete
-- the 0030 row from drizzle.__drizzle_migrations (hash of the up file) so a later
-- migrate can re-apply it. Authored scripts are dropped: each script must be authored
-- again before it runs.
DROP TABLE IF EXISTS "hypercrawl"."authored_scripts";

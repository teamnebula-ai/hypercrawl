-- Reverses drizzle/0026_account_leases.sql. Run as the migration owner, then delete
-- the 0026 row from drizzle.__drizzle_migrations so a later migrate can re-apply it.
-- Leases, budgets, strikes and re-auth flags are dropped; account health in
-- platform_accounts is untouched.
DROP TABLE IF EXISTS "hypercrawl"."account_leases";

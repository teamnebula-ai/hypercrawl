-- Reverses drizzle/0028_script_action_receipts.sql. Run as the migration owner, then delete
-- the 0028 row from drizzle.__drizzle_migrations (hash of the up file) so a later
-- migrate can re-apply it. Script idempotency receipts are dropped: after this a
-- repeat of an earlier script action is no longer recognised as a duplicate.
DROP TABLE IF EXISTS "hypercrawl"."script_action_receipts";

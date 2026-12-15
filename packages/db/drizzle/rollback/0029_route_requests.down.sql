-- Reverses drizzle/0029_route_requests.sql. Run as the migration owner, then delete
-- the 0029 row from drizzle.__drizzle_migrations (hash of the up file) so a later
-- migrate can re-apply it. The router request log is dropped; set
-- HYPERCRAWL_ROUTER_LOG=memory (or off) on a server built for 0029 after this.
DROP TABLE IF EXISTS "hypercrawl"."route_requests";

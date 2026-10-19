import type { RegistryTestEnv } from "../../../registry/src/test-helpers.js";

/** Each assertion rolls its writes and tenant GUC back on the same connection. */
export async function asTenant(env: RegistryTestEnv, tenant: string, query: string, values: unknown[] = []) {
  const c = env.admin;
  await c.query("BEGIN");
  try {
    await c.query("SET LOCAL ROLE hypercrawl_app");
    await c.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant]);
    return (await c.query(query, values)).rows;
  } finally { await c.query("ROLLBACK"); }
}

/** Real ownership makes this fail if a migration omits FORCE ROW LEVEL SECURITY. */
export async function readAsOwner(env: RegistryTestEnv, table: string) {
  if (!/^[a-z_]+$/.test(table)) throw new Error("Expected a test table identifier");
  const c = env.admin, role = `${table}_test_owner`;
  await c.query("BEGIN");
  try {
    await c.query(`CREATE ROLE ${role} NOLOGIN`);
    await c.query(`GRANT USAGE ON SCHEMA hypercrawl TO ${role}`);
    await c.query(`ALTER TABLE hypercrawl.${table} OWNER TO ${role}`);
    await c.query(`SET LOCAL ROLE ${role}`);
    return (await c.query(`SELECT id FROM hypercrawl.${table}`)).rows;
  } finally { await c.query("ROLLBACK"); }
}

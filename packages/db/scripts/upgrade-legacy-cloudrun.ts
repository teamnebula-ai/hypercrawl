/** Audit by default; explicitly apply one pinned, transactional legacy upgrade. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import type { PoolClient } from "pg";
import { isSupabaseConnectionString } from "../src/connection.js";

const APP = "hypercrawl_app";
const SERVICE = "hypercrawl_service";
const OWNER = "hypercrawl_owner";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../drizzle");
const identifier = /^[a-z_][a-z0-9_]{0,62}$/;
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
type Connection = Pick<Client | PoolClient, "query">;
type Role = { name: string; login: boolean; superuser: boolean; createDb: boolean; createRole: boolean; inherit: boolean; replication: boolean; bypass: boolean };
type ObjectOwner = { schema: string; name: string; kind: string; args?: string; owner: string };
type Migration = { tag: string; when: number; hash: string; sql: string[] };

export interface UpgradeOptions {
  expectedDatabase: string;
  runtimeRole: string;
  /** Explicitly rehearse narrowly scoped, temporary membership grants; audit rolls them back. */
  temporaryAccess?: boolean;
  /** Injection for an isolated rehearsal; the CLI always uses this release's files. */
  migrationsDirectory?: string;
}
export interface UpgradeAudit {
  database: string;
  actor: string;
  runtimeRole: string;
  applied: string[];
  pending: string[];
  sourceManifest: string;
  planHash: string;
  requiresLegacyLoginRetirement: boolean;
  activeLegacySessions: number;
  administratorOwnerAccessAfterUpgrade: "admin-set-noinherit" | "unchanged-superuser";
  issues: string[];
}
export class UpgradeError extends Error {}

function manifest(directory: string): Migration[] {
  const entries = (JSON.parse(readFileSync(resolve(directory, "meta/_journal.json"), "utf8")) as {
    entries: Array<{ tag: string; when: number; idx: number }>;
  }).entries;
  return entries.map((entry, index) => {
    if (entry.idx !== index || !/^\d{4}_[a-z0-9_]+$/.test(entry.tag) || !Number.isSafeInteger(entry.when)
      || (index > 0 && entry.when <= entries[index - 1]!.when)) throw new UpgradeError("Invalid release migration manifest");
    const source = readFileSync(resolve(directory, `${entry.tag}.sql`), "utf8");
    return { tag: entry.tag, when: entry.when, hash: createHash("sha256").update(source).digest("hex"),
      sql: source.split("--> statement-breakpoint").filter((statement) => statement.trim()) };
  });
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function validate(options: UpgradeOptions): void {
  if (!identifier.test(options.expectedDatabase) || !identifier.test(options.runtimeRole)
    || [APP, SERVICE, OWNER, "postgres"].includes(options.runtimeRole)) throw new UpgradeError("Explicit database and restricted runtime role are required");
}
const canonical = (r: Role | undefined, app: boolean) => Boolean(r && !r.login && !r.superuser && !r.createDb
  && !r.createRole && !r.replication && r.bypass === !app && (!app || !r.inherit));
const restricted = (r: Role | undefined) => Boolean(r && r.login && !r.superuser && !r.createDb && !r.createRole
  && !r.replication && !r.bypass && !r.inherit);

type Membership = { role: string; grantor: string; admin: boolean; inherit: boolean; set: boolean };
async function actorMemberships(client: Connection): Promise<Membership[]> {
  return (await client.query(`SELECT r.rolname AS role,g.rolname AS grantor,m.admin_option AS admin,
    COALESCE((to_jsonb(m)->>'inherit_option')::boolean,u.rolinherit) AS inherit,
    COALESCE((to_jsonb(m)->>'set_option')::boolean,true) AS set FROM pg_auth_members m
    JOIN pg_roles r ON r.oid=m.roleid JOIN pg_roles u ON u.oid=m.member JOIN pg_roles g ON g.oid=m.grantor
    WHERE u.rolname=current_user AND r.rolname=ANY($1::text[]) ORDER BY r.rolname,g.rolname`, [[APP, OWNER]])).rows;
}

async function ensureTemporaryMembership(client: Connection, role: string, actor: string): Promise<void> {
  const state = (await client.query(`SELECT pg_has_role(current_user,$1,'USAGE') AS usable,
    pg_has_role(current_user,$1,'SET') AS settable,
    EXISTS(SELECT 1 FROM pg_auth_members WHERE roleid=(SELECT oid FROM pg_roles WHERE rolname=$1)
      AND member=(SELECT oid FROM pg_roles WHERE rolname=current_user) AND admin_option) AS admin`, [role])).rows[0]!;
  if (state.usable && state.settable && state.admin) return;
  // Re-granting ADMIN to our own administrator membership creates a grantor
  // cycle on PostgreSQL 16+. Keep its existing ADMIN edge and add only access.
  const admin = state.admin ? "" : "ADMIN TRUE, ";
  await client.query(`GRANT ${quote(role)} TO ${quote(actor)} WITH ${admin}INHERIT TRUE, SET TRUE`);
}

async function prepareTemporaryAccess(client: Connection, options: UpgradeOptions): Promise<Membership[]> {
  // Catalog-only admission before a grant. CREATEROLE is not assumed to imply
  // authority: PostgreSQL/Cloud SQL must independently authorize each GRANT.
  const admission = (await client.query(`SELECT current_database() AS database,current_user AS actor,
    a.rolsuper AS superuser,a.rolcreaterole AS create_role,a.rolcreatedb AS create_db,
    EXISTS(SELECT 1 FROM pg_shdepend WHERE refobjid=(SELECT oid FROM pg_roles WHERE rolname=$1)
      AND dbid NOT IN(0,(SELECT oid FROM pg_database WHERE datname=current_database()))) AS other_database,
    EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE c.relowner=(SELECT oid FROM pg_roles WHERE rolname=$1) AND n.nspname NOT IN('hypercrawl','drizzle','pg_toast')) AS foreign_relation,
    EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE p.proowner=(SELECT oid FROM pg_roles WHERE rolname=$1)
      AND NOT(n.nspname IN('hypercrawl','drizzle') OR (n.nspname='public' AND p.proname IN('current_tenant_id','fn_grant_select_except')))) AS foreign_function
    FROM pg_roles a WHERE a.rolname=current_user`, [APP])).rows[0]!;
  if (admission.database !== options.expectedDatabase || [APP, SERVICE, OWNER, options.runtimeRole].includes(admission.actor)
    || (!admission.superuser && (!admission.create_role || !admission.create_db))
    || admission.other_database || admission.foreign_relation || admission.foreign_function) {
    throw new UpgradeError("Temporary membership admission failed; use the separate administrator on the dedicated database");
  }
  const before = await actorMemberships(client);
  if (!admission.superuser) {
    for (const role of [APP, OWNER]) {
      if (!(await client.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role])).rowCount) continue;
      await ensureTemporaryMembership(client, role, admission.actor);
    }
  }
  return before;
}

async function restoreAppMemberships(client: Connection, before: Membership[], actor: string): Promise<void> {
  before = before.filter((edge) => edge.role === APP);
  const current = (await actorMemberships(client)).filter((edge) => edge.role === APP);
  // Revoke dependent grants before the administrator edges that authorize them.
  for (const edge of [...current].sort((a, b) => Number(a.admin) - Number(b.admin))) {
    if (!before.some((old) => old.role === edge.role && old.grantor === edge.grantor)) {
      const grantor = edge.grantor === "cloudsqladmin" ? "" : ` GRANTED BY ${quote(edge.grantor)}`;
      await client.query(`REVOKE ${quote(edge.role)} FROM ${quote(actor)}${grantor}`);
    }
  }
  for (const edge of before) {
    const now = current.find((item) => item.role === edge.role && item.grantor === edge.grantor);
    if (!now || now.admin !== edge.admin || now.inherit !== edge.inherit || now.set !== edge.set) {
      await client.query(`GRANT ${quote(edge.role)} TO ${quote(actor)} WITH ADMIN ${edge.admin}, INHERIT ${edge.inherit}, SET ${edge.set} GRANTED BY ${quote(edge.grantor)}`);
    }
  }
  if (digest((await actorMemberships(client)).filter((edge) => edge.role === APP)) !== digest(before)) throw new UpgradeError("Temporary app-role memberships were not restored exactly");
}

async function constrainOwnerAccess(client: Connection, actor: string): Promise<void> {
  // Keep maintenance authority explicitly, without inheriting owner privileges.
  // PostgreSQL records auto-creator ADMIN grants under its bootstrap superuser;
  // Cloud SQL records managed grants under cloudsqladmin. Neither is impersonated.
  const edges = (await actorMemberships(client)).filter((edge) => edge.role === OWNER);
  for (const edge of edges.filter((edge) => edge.inherit)) {
    if (edge.grantor === actor && !edge.admin) {
      await client.query(`REVOKE ${quote(OWNER)} FROM ${quote(actor)} GRANTED BY ${quote(actor)}`);
    } else if (edge.grantor === actor || edge.grantor === "cloudsqladmin") {
      await client.query(`GRANT ${quote(OWNER)} TO ${quote(actor)} WITH INHERIT FALSE, SET TRUE`);
    } else throw new UpgradeError("Owner membership inheritance requires the original grantor to remove it");
  }
  const settable = (await client.query("SELECT pg_has_role(current_user,$1,'SET') AS allowed", [OWNER])).rows[0]!.allowed;
  if (!settable) await client.query(`GRANT ${quote(OWNER)} TO ${quote(actor)} WITH INHERIT FALSE, SET TRUE`);
  const final = (await actorMemberships(client)).filter((edge) => edge.role === OWNER);
  if (final.some((edge) => edge.inherit) || !final.some((edge) => edge.admin)
    || !(await client.query("SELECT pg_has_role(current_user,$1,'SET') AS allowed", [OWNER])).rows[0]!.allowed) {
    throw new UpgradeError("Administrator owner access does not match ADMIN/SET without inheritance");
  }
}

async function inspect(client: Connection, options: UpgradeOptions, migrations: Migration[]): Promise<{
  audit: UpgradeAudit; roles: Role[]; objects: ObjectOwner[]; actorSuperuser: boolean;
}> {
  const state = (await client.query(`SELECT current_database() AS database, current_user AS actor,
    (SELECT rolname FROM pg_roles WHERE oid = (SELECT datdba FROM pg_database WHERE datname=current_database())) AS database_owner,
    (SELECT pg_has_role(current_user,datdba,'USAGE') FROM pg_database WHERE datname=current_database()) AS database_owner_usable,
    (SELECT count(*)::int FROM pg_stat_activity WHERE usename=$1 AND pid<>pg_backend_pid()) AS active_legacy_sessions,
    (SELECT count(*)::int FROM pg_shdepend WHERE refobjid=(SELECT oid FROM pg_roles WHERE rolname=$1)
      AND dbid NOT IN (0,(SELECT oid FROM pg_database WHERE datname=current_database()))) AS other_database_dependencies`, [APP])).rows[0]!;
  if (state.database !== options.expectedDatabase) throw new UpgradeError("Connected database does not match the explicit target");
  const roles: Role[] = (await client.query(`SELECT rolname AS name,rolcanlogin AS login,rolsuper AS superuser,
    rolcreatedb AS "createDb",rolcreaterole AS "createRole",rolinherit AS inherit,
    rolreplication AS replication,rolbypassrls AS bypass FROM pg_roles
    WHERE rolname=ANY($1::text[]) ORDER BY rolname`, [[APP, SERVICE, OWNER, options.runtimeRole, state.actor]])).rows;
  const parents: Array<{ role: string; member: string; admin: boolean; inherit: boolean; set: boolean }> = (await client.query(`SELECT r.rolname AS role,
    u.rolname AS member,m.admin_option AS admin,COALESCE((to_jsonb(m)->>'inherit_option')::boolean,u.rolinherit) AS inherit,
    COALESCE((to_jsonb(m)->>'set_option')::boolean,true) AS set FROM pg_auth_members m
    JOIN pg_roles r ON r.oid=m.roleid JOIN pg_roles u ON u.oid=m.member
    WHERE u.rolname=ANY($1::text[]) ORDER BY u.rolname,r.rolname`, [[APP, SERVICE, OWNER, options.runtimeRole]])).rows;
  const objects: ObjectOwner[] = (await client.query(`SELECT n.nspname AS schema,c.relname AS name,c.relkind::text AS kind,r.rolname AS owner
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_roles r ON r.oid=c.relowner
    WHERE c.relkind IN ('r','p','v','m','S','f') AND (n.nspname IN ('hypercrawl','drizzle') OR r.rolname=$1)
    UNION ALL SELECT n.nspname,p.proname,'function',r.rolname
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner
    WHERE n.nspname IN ('hypercrawl','drizzle') OR r.rolname=$1
    ORDER BY schema,name,kind`, [APP])).rows;
  const namespaces: Array<{ name: string; owner: string }> = (await client.query(`SELECT n.nspname AS name,r.rolname AS owner
    FROM pg_namespace n JOIN pg_roles r ON r.oid=n.nspowner
    WHERE n.nspname IN ('hypercrawl','drizzle') OR r.rolname=$1 ORDER BY n.nspname`, [APP])).rows;
  const journal: Array<{ hash: string; created_at: string }> = (await client.query(
    "SELECT hash,created_at FROM drizzle.__drizzle_migrations ORDER BY created_at,id")).rows;
  if (journal.length < 4 || journal.length > migrations.length || journal.some((entry, index) => {
    const expected = migrations[index];
    return !expected || entry.hash !== expected.hash || Number(entry.created_at) !== expected.when;
  })) throw new UpgradeError("Migration journal is not the exact known release prefix; refusing to skip or relabel migrations");
  const issues: string[] = [];
  const app = roles.find((role) => role.name === APP);
  const service = roles.find((role) => role.name === SERVICE);
  const owner = roles.find((role) => role.name === OWNER);
  const runtime = roles.find((role) => role.name === options.runtimeRole);
  const actor = roles.find((role) => role.name === state.actor);
  const retirement = !canonical(app, true);
  if (!app || app.superuser || app.replication || app.bypass
    || parents.some((p) => p.member === APP && p.role !== "cloudsqlsuperuser")) issues.push("Unexpected legacy app role privileges or memberships");
  if (!canonical(service, false) || parents.some((p) => p.member === SERVICE)) issues.push("Service role does not match the canonical NOLOGIN boundary");
  if (owner && (!canonical(owner, true) || parents.some((p) => p.member === OWNER))) issues.push("Owner role must be an unprivileged NOLOGIN role without parent memberships");
  if (!restricted(runtime) || parents.some((p) => p.member === options.runtimeRole && (![APP, SERVICE].includes(p.role) || p.admin || p.inherit || !p.set))) issues.push("Runtime role is not restricted to the application and service roles");
  if (!actor || (!actor.superuser && (!actor.createRole || !actor.createDb)) || [APP, SERVICE, OWNER, options.runtimeRole].includes(state.actor)) issues.push("Use a separate migration administrator with role and database ownership authority; never retire the connected login");
  if (Number(state.active_legacy_sessions) !== 0 && retirement) issues.push("Legacy app login has other active sessions");
  if (Number(state.other_database_dependencies) !== 0) issues.push("Legacy app role has dependencies in another database");
  const managed = (schema: string, name: string, kind: string) => ["hypercrawl", "drizzle"].includes(schema)
    || (schema === "public" && kind === "function" && ["current_tenant_id", "fn_grant_select_except"].includes(name));
  if (objects.some((object) => !managed(object.schema, object.name, object.kind))) issues.push("Legacy role owns objects outside the dedicated schemas and known public helpers");
  if (objects.some((object) => ![APP, OWNER, state.actor].includes(object.owner))) issues.push("Managed schema contains objects owned by an unexpected role");
  if (namespaces.some((ns) => !["hypercrawl", "drizzle"].includes(ns.name) || ![APP, OWNER, state.actor].includes(ns.owner))) issues.push("Unexpected schema ownership");
  if (![APP, OWNER, state.actor].includes(state.database_owner)
    && !(state.database_owner === "cloudsqlsuperuser" && state.database_owner_usable)) issues.push("Unexpected database owner");
  const sourceManifest = digest({ migrations: migrations.map(({ tag, when, hash }) => ({ tag, when, hash })),
    bootstrap: digest(readFileSync(resolve(options.migrationsDirectory ?? root, "rls_bootstrap.sql"), "utf8")),
    tool: digest(readFileSync(fileURLToPath(import.meta.url), "utf8")) });
  const summary = { database: state.database as string, actor: state.actor as string, runtimeRole: options.runtimeRole,
    applied: migrations.slice(0, journal.length).map((m) => m.tag), pending: migrations.slice(journal.length).map((m) => m.tag),
    sourceManifest, requiresLegacyLoginRetirement: retirement, activeLegacySessions: Number(state.active_legacy_sessions), issues };
  const administratorOwnerAccessAfterUpgrade = actor?.superuser ? "unchanged-superuser" as const : "admin-set-noinherit" as const;
  const administratorMemberships = await actorMemberships(client);
  return { audit: { ...summary, administratorOwnerAccessAfterUpgrade, planHash: digest({ summary, administratorOwnerAccessAfterUpgrade, administratorMemberships, roles, parents, objects, namespaces, databaseOwner: state.database_owner }) },
    roles, objects, actorSuperuser: Boolean(actor?.superuser) };
}

export async function auditLegacyCloudRunUpgrade(client: Connection, options: UpgradeOptions): Promise<UpgradeAudit> {
  validate(options);
  const migrations = manifest(options.migrationsDirectory ?? root);
  await client.query(options.temporaryAccess ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='300s'");
    if (options.temporaryAccess) await prepareTemporaryAccess(client, options);
    return (await inspect(client, options, migrations)).audit;
  }
  finally { await client.query("ROLLBACK"); }
}

async function transferOwnership(client: Connection): Promise<void> {
  // Never REASSIGN OWNED: that can move objects outside this dedicated database scope.
  // The new owner needs CREATE on the containing schema before object transfer.
  for (const schema of ["hypercrawl", "drizzle"]) await client.query(`ALTER SCHEMA ${quote(schema)} OWNER TO ${quote(OWNER)}`);
  const relations: Array<{ schema: string; name: string; kind: string }> = (await client.query(`SELECT n.nspname AS schema,c.relname AS name,c.relkind::text AS kind
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname IN ('hypercrawl','drizzle') AND c.relkind IN ('r','p','v','m','S','f')
    ORDER BY CASE WHEN c.relkind='S' THEN 1 ELSE 0 END,c.relname`)).rows;
  for (const relation of relations) {
    const command = ({ S: "SEQUENCE", v: "VIEW", m: "MATERIALIZED VIEW", f: "FOREIGN TABLE" } as Record<string, string>)[relation.kind] ?? "TABLE";
    await client.query(`ALTER ${command} ${quote(relation.schema)}.${quote(relation.name)} OWNER TO ${quote(OWNER)}`);
  }
  const functions: Array<{ schema: string; name: string; args: string; kind: string }> = (await client.query(`SELECT n.nspname AS schema,p.proname AS name,
    pg_get_function_identity_arguments(p.oid) AS args,p.prokind::text AS kind FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname IN ('hypercrawl','drizzle') OR (n.nspname='public' AND p.proname IN ('current_tenant_id','fn_grant_select_except'))`)).rows;
  for (const fn of functions) {
    if (!["f", "p", "w"].includes(fn.kind)) throw new UpgradeError("Unexpected aggregate in managed schema");
    await client.query(`ALTER ${fn.kind === "p" ? "PROCEDURE" : "FUNCTION"} ${quote(fn.schema)}.${quote(fn.name)}(${fn.args}) OWNER TO ${quote(OWNER)}`);
  }
}

async function tableFingerprint(client: Connection, table: "platform_accounts" | "sessions", columns?: string[]): Promise<{ columns: string[]; hash: string; count: number }> {
  const names = columns ?? (await client.query(`SELECT a.attname AS name FROM pg_attribute a
    WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`, [`hypercrawl.${table}`])).rows.map((r: { name: string }) => r.name);
  // Only a digest leaves PostgreSQL; neither ciphertext nor proxy values are selected.
  const rows = (await client.query(`SELECT id::text,encode(sha256(convert_to(row_to_json(snapshot)::text,'UTF8')),'hex') AS fingerprint
    FROM (SELECT ${names.map(quote).join(",")} FROM hypercrawl.${quote(table)} ORDER BY id) snapshot`)).rows;
  return { columns: names, hash: digest(rows), count: rows.length };
}

export async function applyLegacyCloudRunUpgrade(client: Connection, options: UpgradeOptions & {
  confirmPlan: string; retireLegacyAppLogin: boolean;
}): Promise<UpgradeAudit & { preservedAccountRows: number; preservedSessionRows: number; administratorOwnerMemberships: Membership[] }> {
  validate(options);
  const directory = options.migrationsDirectory ?? root;
  const migrations = manifest(directory);
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='300s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('hypercrawl:legacy-cloudrun-upgrade',0))");
    const originalMemberships = await actorMemberships(client);
    if (options.temporaryAccess) await prepareTemporaryAccess(client, options);
    await client.query("LOCK TABLE drizzle.__drizzle_migrations,hypercrawl.platform_accounts,hypercrawl.sessions IN SHARE ROW EXCLUSIVE MODE");
    const before = await inspect(client, options, migrations);
    if (before.audit.planHash !== options.confirmPlan) throw new UpgradeError("Audit plan changed; inspect a fresh plan before applying");
    if (before.audit.issues.length) throw new UpgradeError(before.audit.issues.join("; "));
    if (before.audit.requiresLegacyLoginRetirement && !options.retireLegacyAppLogin) throw new UpgradeError("Explicit legacy app login retirement is required");
    const accounts = await tableFingerprint(client, "platform_accounts");
    const sessions = await tableFingerprint(client, "sessions");
    const ownerExisted = before.roles.some((role) => role.name === OWNER);
    if (!ownerExisted) await client.query(`CREATE ROLE ${quote(OWNER)} NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE`);
    if (!before.actorSuperuser) await ensureTemporaryMembership(client, OWNER, before.audit.actor);
    await client.query(`ALTER DATABASE ${quote(options.expectedDatabase)} OWNER TO ${quote(OWNER)}`);
    await transferOwnership(client);
    const inherited = (await client.query(`SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid
      JOIN pg_roles u ON u.oid=m.member WHERE u.rolname=$1`, [APP])).rows;
    for (const parent of inherited) await client.query(`REVOKE ${quote(parent.rolname)} FROM ${quote(APP)}`);
    // The admission check already proved the privileged attributes false.
    // Cloud SQL forbids even redundant SUPERUSER/REPLICATION/BYPASSRLS clauses.
    await client.query(`ALTER ROLE ${quote(APP)} NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE`);
    const version = Number((await client.query("SHOW server_version_num")).rows[0]!.server_version_num);
    const membership = version >= 160000 ? " WITH INHERIT FALSE, SET TRUE" : "";
    await client.query(`GRANT ${quote(APP)},${quote(SERVICE)} TO ${quote(options.runtimeRole)}${membership}`);
    await client.query(`SET LOCAL ROLE ${quote(OWNER)}`);
    await client.query("SET LOCAL search_path=hypercrawl,public");
    const bootstrap = readFileSync(resolve(directory, "rls_bootstrap.sql"), "utf8");
    await client.query(bootstrap);
    for (const migration of migrations.slice(before.audit.applied.length)) {
      for (const statement of migration.sql) await client.query(statement);
      await client.query("INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES($1,$2)", [migration.hash, migration.when]);
    }
    await client.query(bootstrap);
    await client.query("RESET ROLE");
    const afterAccounts = await tableFingerprint(client, "platform_accounts", accounts.columns);
    const afterSessions = await tableFingerprint(client, "sessions", sessions.columns);
    if (afterAccounts.hash !== accounts.hash || afterSessions.hash !== sessions.hash) throw new UpgradeError("Existing account or session rows changed; rolling back the entire upgrade");
    const after = await inspect(client, options, migrations);
    if (after.audit.pending.length || after.audit.issues.length || after.audit.requiresLegacyLoginRetirement) throw new UpgradeError("Post-upgrade audit failed");
    const leaked = (await client.query(`SELECT has_column_privilege($1,'hypercrawl.platform_accounts','storage_state_encrypted','SELECT')
      OR has_column_privilege($1,'hypercrawl.platform_accounts','proxy_url_encrypted','SELECT')
      OR has_column_privilege($1,'hypercrawl.platform_accounts','proxy_url','SELECT')
      OR has_column_privilege($1,'hypercrawl.sessions','storage_state_encrypted','SELECT') AS leaked`, [APP])).rows[0]!.leaked;
    if (leaked) throw new UpgradeError("Application role can read protected ciphertext; rolling back");
    await restoreAppMemberships(client, originalMemberships, before.audit.actor);
    if (!before.actorSuperuser) await constrainOwnerAccess(client, before.audit.actor);
    const administratorOwnerMemberships = (await actorMemberships(client)).filter((edge) => edge.role === OWNER);
    await client.query("COMMIT");
    return { ...after.audit, preservedAccountRows: accounts.count, preservedSessionRows: sessions.count, administratorOwnerMemberships };
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const values = new Set(["--database", "--runtime-role", "--confirm-plan"]);
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!;
    if (seen.has(flag) || (!values.has(flag) && !["--apply", "--retire-legacy-app-login", "--temporary-access"].includes(flag))) throw new UpgradeError("Unknown or duplicate option");
    seen.add(flag);
    if (values.has(flag) && (!args[++index] || args[index]!.startsWith("--"))) throw new UpgradeError("Option requires a value");
  }
  const value = (flag: string) => { const index = args.indexOf(flag); return index < 0 ? undefined : args[index + 1]; };
  const expectedDatabase = value("--database") ?? "";
  const runtimeRole = value("--runtime-role") ?? "";
  const options = { expectedDatabase, runtimeRole, temporaryAccess: args.includes("--temporary-access") };
  validate(options);
  const url = process.env.HYPERCRAWL_MIGRATION_DATABASE_URL;
  if (!url) throw new UpgradeError("HYPERCRAWL_MIGRATION_DATABASE_URL is required; use a separate migration administrator");
  const client = new Client({ connectionString: url, ssl: isSupabaseConnectionString(url) ? { rejectUnauthorized: false } : undefined });
  await client.connect();
  try {
    const report = args.includes("--apply") ? await applyLegacyCloudRunUpgrade(client, {
      ...options, confirmPlan: value("--confirm-plan") ?? "", retireLegacyAppLogin: args.includes("--retire-legacy-app-login"),
    }) : await auditLegacyCloudRunUpgrade(client, options);
    console.log(JSON.stringify({ mode: args.includes("--apply") ? "applied" : "audit", ...report }));
  } finally { await client.end(); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void main().catch((error: unknown) => {
  console.error(`ERROR: ${error instanceof UpgradeError ? error.message : "Legacy Cloud Run database upgrade failed; no credentials are printed"}`);
  process.exitCode = 1;
});

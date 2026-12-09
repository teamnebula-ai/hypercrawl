/**
 * Copy HyperCrawl's identity rows from the Cloud Run database into the VM
 * database (ENG-2096: the VM is the one deployment that survives).
 *
 * Tables, in foreign-key order: tenants, users, api_keys, platform_accounts,
 * instagram_action_receipts. request_log and capability_memory are left behind:
 * the first is history, the second is relearned.
 *
 * Every row keeps its id, so a product key (api_keys.key_hash) resolves to the
 * same tenant after the move. A row whose id is already in the target is
 * skipped, never overwritten, so the copy is safe to rerun. Anything that would
 * collide with a different row (a slug, an email, a key hash, an account label
 * or an idempotency key owned by another id), or a credential that does not
 * decrypt under the source key, is a blocking conflict: `applyMerge` refuses to
 * write while any exists.
 *
 * platform_accounts holds SESSION_ENC_KEY ciphertext. Each blob is decrypted
 * with the source key and re-encrypted with the target key under the same AAD:
 * storage_state_encrypted is bound to the row id for org accounts and unbound
 * for pooled ones (org-accounts.ts / accounts.ts); proxy_url_encrypted is bound
 * to tenant and id (account-proxy-secret.ts). Tenant and id do not change.
 */

import type { ClientBase } from "pg";
import { decrypt, encrypt } from "./crypto.js";

export const MERGE_TABLES = ["tenants", "users", "api_keys", "platform_accounts", "instagram_action_receipts"] as const;
export type MergeTable = (typeof MERGE_TABLES)[number];

/** Columns that must be unique across rows, besides the id. */
const UNIQUE: Record<MergeTable, string[][]> = {
  tenants: [["slug"]],
  users: [["email"]],
  api_keys: [["key_hash"]],
  platform_accounts: [["tenant_id", "platform", "label"]],
  instagram_action_receipts: [["tenant_id", "idempotency_key"]],
};

/** Foreign keys that must resolve in the target once earlier tables are copied. */
const PARENTS: Partial<Record<MergeTable, Array<[string, MergeTable]>>> = {
  api_keys: [["tenant_id", "tenants"], ["user_id", "users"]],
  platform_accounts: [["tenant_id", "tenants"]],
  instagram_action_receipts: [["tenant_id", "tenants"], ["account_id", "platform_accounts"]],
};

type Row = Record<string, unknown> & { id: string };

export interface TablePlan {
  table: MergeTable;
  source: number;
  /** Same id already in the target: left as it is. */
  present: number;
  insert: number;
  conflicts: string[];
}

export interface MergePlan {
  tables: TablePlan[];
  /** platform_accounts blobs that decrypted under the source key and were re-encrypted. */
  reencrypted: number;
  blocked: boolean;
  applied: boolean;
}

export interface MergeKeys {
  source: Buffer;
  target: Buffer;
}

export interface MergeOptions {
  /** Role taken for the transaction on both sides (the Cloud Run login can only read as hypercrawl_service). */
  role?: string;
}

async function begin(c: ClientBase, mode: "READ ONLY" | "READ WRITE", role?: string): Promise<void> {
  // REPEATABLE READ: every table is read from one snapshot, so a row written
  // mid-run cannot appear in a child table without its parent.
  await c.query(`BEGIN ISOLATION LEVEL REPEATABLE READ ${mode}`);
  // to_jsonb renders bytea through bytea_output; hex is the only form the
  // parser below (and jsonb_populate_record) reads back losslessly.
  await c.query("SET LOCAL bytea_output = 'hex'");
  if (role) {
    if (!/^[a-z_][a-z0-9_]*$/.test(role)) throw new Error(`invalid role name: ${role}`);
    await c.query(`SET LOCAL ROLE ${role}`);
  }
}

const hexToBuf = (v: unknown): Buffer | null =>
  typeof v === "string" && v.startsWith("\\x") ? Buffer.from(v.slice(2), "hex") : null;
const bufToHex = (b: Buffer): string => `\\x${b.toString("hex")}`;
const tupleKey = (row: Record<string, unknown>, cols: string[]) => JSON.stringify(cols.map((c) => row[c]));

async function readRows(c: ClientBase, table: MergeTable): Promise<Row[]> {
  // to_jsonb keeps every type lossless (bytea as \x hex, jsonb as JSON), and
  // jsonb_populate_record turns it back into the table's own row type on insert.
  const res = await c.query<{ j: string }>(`SELECT to_jsonb(t)::text AS j FROM hypercrawl."${table}" t ORDER BY t.id`);
  return res.rows.map((r) => JSON.parse(r.j) as Row);
}

async function columns(c: ClientBase, table: MergeTable): Promise<Set<string>> {
  const res = await c.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'hypercrawl' AND table_name = $1",
    [table],
  );
  return new Set(res.rows.map((r) => r.column_name));
}

/** Decrypt under the source key with the first AAD that fits; re-encrypt under the target key with that AAD. */
function reencrypt(blob: Buffer, keys: MergeKeys, aads: Array<Buffer | undefined>): Buffer | null {
  for (const aad of aads) {
    let plain: Buffer;
    try {
      plain = decrypt(blob, keys.source, aad);
    } catch {
      continue;
    }
    const out = encrypt(plain, keys.target, aad);
    // Prove the round trip before anything is written.
    if (!decrypt(out, keys.target, aad).equals(plain)) throw new Error("re-encryption round trip failed");
    return out;
  }
  return null;
}

export function reencryptAccount(row: Row, keys: MergeKeys): { row: Row; count: number } | { error: string } {
  const out: Row = { ...row };
  let count = 0;
  const state = hexToBuf(row.storage_state_encrypted);
  if (!state) return { error: `platform_accounts ${row.id}: storage_state_encrypted missing` };
  const idAad = Buffer.from(row.id, "utf8");
  const order = row.external_org_id ? [idAad, undefined] : [undefined, idAad];
  const nextState = reencrypt(state, keys, order);
  if (!nextState) return { error: `platform_accounts ${row.id}: storage_state does not decrypt with the source key` };
  out.storage_state_encrypted = bufToHex(nextState);
  count += 1;
  const proxy = hexToBuf(row.proxy_url_encrypted);
  if (proxy) {
    const aad = Buffer.from(`platform_accounts.proxy_url:${String(row.tenant_id)}:${row.id}`, "utf8");
    const nextProxy = reencrypt(proxy, keys, [aad]);
    if (!nextProxy) return { error: `platform_accounts ${row.id}: proxy_url does not decrypt with the source key` };
    out.proxy_url_encrypted = bufToHex(nextProxy);
    count += 1;
  }
  return { row: out, count };
}

interface Planned {
  plan: MergePlan;
  inserts: Map<MergeTable, Row[]>;
}

async function build(source: ClientBase, target: ClientBase, keys: MergeKeys): Promise<Planned> {
  const inserts = new Map<MergeTable, Row[]>();
  const tables: TablePlan[] = [];
  // Ids each table will hold after the copy, for the parent checks of later tables.
  const finalIds = new Map<MergeTable, Set<string>>();
  let reencrypted = 0;
  for (const table of MERGE_TABLES) {
    const [src, dst, dstCols] = [await readRows(source, table), await readRows(target, table), await columns(target, table)];
    const dstById = new Map(dst.map((r) => [r.id, r]));
    const tp: TablePlan = { table, source: src.length, present: 0, insert: 0, conflicts: [] };
    const taken = UNIQUE[table].map((cols) => new Map(dst.map((r) => [tupleKey(r, cols), r.id])));
    const rows: Row[] = [];
    for (const raw of src) {
      const missing = Object.keys(raw).filter((c) => !dstCols.has(c) && raw[c] !== null);
      if (missing.length) {
        tp.conflicts.push(`${table} ${raw.id}: target has no column ${missing.join(", ")} (migrate the VM first)`);
        continue;
      }
      if (dstById.has(raw.id)) {
        tp.present += 1;
        continue;
      }
      let blocked = false;
      UNIQUE[table].forEach((cols, i) => {
        const owner = taken[i]!.get(tupleKey(raw, cols));
        if (owner !== undefined && owner !== raw.id) {
          tp.conflicts.push(`${table} ${raw.id}: ${cols.join("+")} already belongs to ${owner}`);
          blocked = true;
        }
      });
      for (const [col, parent] of PARENTS[table] ?? []) {
        if (!finalIds.get(parent)?.has(String(raw[col]))) {
          tp.conflicts.push(`${table} ${raw.id}: ${col} ${String(raw[col])} not in ${parent}`);
          blocked = true;
        }
      }
      if (blocked) continue;
      let row = raw;
      if (table === "platform_accounts") {
        const r = reencryptAccount(raw, keys);
        if ("error" in r) {
          tp.conflicts.push(r.error);
          continue;
        }
        row = r.row;
        reencrypted += r.count;
      }
      UNIQUE[table].forEach((cols, i) => taken[i]!.set(tupleKey(row, cols), row.id));
      rows.push(row);
    }
    tp.insert = rows.length;
    inserts.set(table, rows);
    finalIds.set(table, new Set([...dst.map((r) => r.id), ...rows.map((r) => r.id)]));
    tables.push(tp);
  }
  const blocked = tables.some((t) => t.conflicts.length > 0);
  return { plan: { tables, reencrypted, blocked, applied: false }, inserts };
}

/** Source and target reads only; nothing is written to either database. */
export async function planMerge(source: ClientBase, target: ClientBase, keys: MergeKeys, opts: MergeOptions = {}): Promise<MergePlan> {
  await begin(source, "READ ONLY", opts.role);
  await begin(target, "READ ONLY", opts.role);
  try {
    return (await build(source, target, keys)).plan;
  } finally {
    await source.query("ROLLBACK");
    await target.query("ROLLBACK");
  }
}

/**
 * Plan, then insert every planned row in ONE target transaction. Refuses (and
 * writes nothing) while any conflict is open. The source is only read.
 */
export async function applyMerge(source: ClientBase, target: ClientBase, keys: MergeKeys, opts: MergeOptions = {}): Promise<MergePlan> {
  await begin(source, "READ ONLY", opts.role);
  await begin(target, "READ WRITE", opts.role);
  try {
    // Lock the target tables so the plan cannot go stale before the inserts land.
    await target.query(`LOCK TABLE ${MERGE_TABLES.map((t) => `hypercrawl."${t}"`).join(", ")} IN SHARE ROW EXCLUSIVE MODE`);
    const { plan, inserts } = await build(source, target, keys);
    if (plan.blocked) {
      await target.query("ROLLBACK");
      return plan;
    }
    for (const table of MERGE_TABLES) {
      for (const row of inserts.get(table) ?? []) {
        const cols = Object.keys(row).map((c) => `"${c.replace(/"/g, '""')}"`).join(", ");
        await target.query(
          `INSERT INTO hypercrawl."${table}" (${cols}) SELECT ${cols} FROM jsonb_populate_record(NULL::hypercrawl."${table}", $1::jsonb)`,
          [JSON.stringify(row)],
        );
      }
    }
    await target.query("COMMIT");
    return { ...plan, applied: true };
  } catch (err) {
    await target.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await source.query("ROLLBACK").catch(() => {});
  }
}

/** One line per table, plus every conflict. */
export function formatPlan(plan: MergePlan): string {
  const lines = ["table\tsource\talready_in_target\tto_insert\tconflicts"];
  for (const t of plan.tables) lines.push(`${t.table}\t${t.source}\t${t.present}\t${t.insert}\t${t.conflicts.length}`);
  lines.push(`re-encrypted blobs: ${plan.reencrypted}`);
  for (const t of plan.tables) for (const c of t.conflicts) lines.push(`CONFLICT ${c}`);
  lines.push(plan.applied ? "APPLIED" : plan.blocked ? "BLOCKED: resolve the conflicts above; nothing was written" : "DRY RUN: nothing was written");
  return lines.join("\n");
}

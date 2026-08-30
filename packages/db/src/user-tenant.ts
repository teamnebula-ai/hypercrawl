import { eq } from "drizzle-orm";
import { getDb } from "./client.js";
import { users } from "./schema.js";

/** Resolve an authenticated user to their active tenant through the service boundary. */
export async function resolveUserTenant(userId: string): Promise<string | null> {
  const [row] = await getDb()
    .select({ tenantId: users.activeTenantId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.tenantId ?? null;
}

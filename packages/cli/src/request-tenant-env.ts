import { currentTenant } from "@hypercrawl/mcp-server";

/** Give legacy CLI session/account adapters the authenticated request tenant. */
export function requestTenantEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const tenantId = currentTenant();
  return tenantId ? { ...env, HYPERCRAWL_TENANT_ID: tenantId } : env;
}

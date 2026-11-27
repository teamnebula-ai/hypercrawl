import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runWithTenant } from "./tenant-context.js";

/** Track SDK callbacks, which can outlive an HTTP response or transport close. */
export function installRequestDrain(server: McpServer, tenantId?: () => string): void {
  let closing = false;
  let stopped: Promise<void> | undefined;
  const active = new Set<Promise<unknown>>();
  const register = server.server.setRequestHandler.bind(server.server);
  server.server.setRequestHandler = (schema, handler) => register(schema, (request, extra) => {
    if (closing) throw new Error("HyperCrawl server is shutting down");
    const task = Promise.resolve().then(() => {
      if (!tenantId) return handler(request, extra);
      const tenant = tenantId();
      if (!tenant.trim()) throw new Error("HyperCrawl request tenant is required");
      // SDK callbacks may run after the auth gate returns or in another context.
      // Restore the HTTP server's captured tenant for injected legacy adapters.
      const tool = (request as { params?: { name?: unknown } }).params?.name;
      return runWithTenant(tenant, () => handler(request, extra), typeof tool === "string" ? tool : request.method);
    });
    active.add(task);
    void task.then(() => active.delete(task), () => active.delete(task));
    return task;
  });
  const close = server.close.bind(server);
  server.close = () => {
    if (stopped) return stopped;
    closing = true;
    stopped = (async () => {
      await Promise.allSettled([...active]);
      await close();
    })();
    return stopped;
  };
}

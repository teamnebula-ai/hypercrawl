import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** Track SDK callbacks, which can outlive an HTTP response or transport close. */
export function installRequestDrain(server: McpServer): void {
  let closing = false;
  let stopped: Promise<void> | undefined;
  const active = new Set<Promise<unknown>>();
  const register = server.server.setRequestHandler.bind(server.server);
  server.server.setRequestHandler = (schema, handler) => register(schema, (request, extra) => {
    if (closing) throw new Error("HyperCrawl server is shutting down");
    const task = Promise.resolve().then(() => handler(request, extra));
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

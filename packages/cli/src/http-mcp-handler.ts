import type { IncomingMessage, ServerResponse } from "node:http";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { GatedHandler } from "./auth-gate.js";

interface RequestTransport extends Transport {
  handleRequest(req: IncomingMessage, res: ServerResponse, parsedBody?: unknown): Promise<void>;
  close(): Promise<void>;
}
interface RequestServer {
  connect(transport: Transport): Promise<void>;
  close(): Promise<void>;
}
export type DrainingHttpMcpHandler = GatedHandler & { stopAndWait(): Promise<void> };

/** Stateless requests own their protocol objects; the process owns their drain. */
export function createStatelessHttpMcpHandler<TTransport extends RequestTransport>(
  createRequestServer: () => RequestServer,
  createTransport: () => TTransport,
): DrainingHttpMcpHandler {
  let closing = false;
  let stopped: Promise<void> | undefined;
  const active = new Set<Promise<void>>();
  const owners = new Set<() => Promise<void>>();
  const cleanupErrors: unknown[] = [];

  async function serve(req: IncomingMessage, res: ServerResponse, parsedBody: unknown): Promise<void> {
    const server = createRequestServer();
    let transport: TTransport | undefined;
    let connected: Promise<void> | undefined;
    let disposed: Promise<void> | undefined;
    let responseClosed = false;
    let releaseTransportWait!: () => void;
    const transportReleased = new Promise<void>((resolve) => { releaseTransportWait = resolve; });
    const close = (): Promise<void> => {
      if (disposed) return disposed;
      responseClosed = true;
      releaseTransportWait();
      disposed = (async () => {
        await connected?.catch(() => undefined);
        const errors: unknown[] = [];
        // Server close fences/awaits callbacks before the transport drops replies.
        try { await server.close(); } catch (error) { errors.push(error); }
        try { await transport?.close(); } catch (error) { errors.push(error); }
        if (errors.length) throw new AggregateError(errors, "HTTP MCP cleanup failed");
      })();
      void disposed.catch((error) => cleanupErrors.push(error));
      return disposed;
    };
    const onClose = (): void => { void close().catch(() => undefined); };
    owners.add(close);
    res.once("close", onClose);
    try {
      transport = createTransport();
      connected = Promise.resolve().then(() => server.connect(transport!));
      await connected;
      if (!responseClosed) {
        // SDK JSON responses can remain pending after close clears their mapping.
        // Callback work and cleanup remain owned by server.close(), below.
        await Promise.race([transport.handleRequest(req, res, parsedBody), transportReleased]);
      }
    } finally {
      try { await close(); }
      finally { owners.delete(close); res.removeListener("close", onClose); }
    }
  }

  const handler: DrainingHttpMcpHandler = Object.assign(
    (req: IncomingMessage, res: ServerResponse, parsedBody: unknown): Promise<void> => {
      if (closing) return Promise.reject(new Error("HTTP MCP is shutting down"));
      // Stateless: no session exists to push into or delete. A held-open
      // GET stream only kept the host billed (ENG-2096), so refuse it as the
      // MCP spec allows; SDK clients then stop opening it.
      if (req.method === "GET" || req.method === "DELETE") {
        res.statusCode = 405;
        res.setHeader("Allow", "POST");
        res.end();
        return Promise.resolve();
      }
      const task = serve(req, res, parsedBody);
      active.add(task);
      void task.then(() => active.delete(task), () => active.delete(task));
      return task;
    },
    { stopAndWait: (): Promise<void> => {
      if (stopped) return stopped;
      closing = true;
      const drains = [...owners].map((close) => close());
      stopped = (async () => {
        await Promise.allSettled([...active, ...drains]);
        if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "HTTP MCP drain failed");
      })();
      return stopped;
    } },
  );
  return handler;
}

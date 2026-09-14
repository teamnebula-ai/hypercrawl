import type { IncomingMessage, ServerResponse } from "node:http";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { SERVICE_UID, type GatedHandler } from "./auth-gate.js";
import { runWithTenant } from "@hypercrawl/mcp-server";

/** Bind verified HTTP identity before constructing or invoking MCP tools. */
export function withMcpTenant(handler: GatedHandler, serviceTenant: string): GatedHandler {
  return (req, res, body, uid) => runWithTenant(
    uid && uid !== SERVICE_UID ? `firebase:${uid}` : serviceTenant,
    () => handler(req, res, body, uid),
  );
}

interface RequestTransport extends Transport {
  handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody?: unknown,
  ): Promise<void>;
  close(): Promise<void>;
}

interface RequestServer {
  connect(transport: Transport): Promise<void>;
  close(): Promise<void>;
}

/**
 * Build a stateless MCP handler with one Protocol server and transport per request.
 *
 * The MCP SDK permits one transport per Protocol instance. Reusing the process-wide
 * stdio server here makes the second HTTP request fail with "Already connected to a
 * transport". The factories keep that lifecycle explicit and unit-testable.
 */
export function createStatelessHttpMcpHandler<TTransport extends RequestTransport>(
  createRequestServer: () => RequestServer,
  createTransport: () => TTransport,
): GatedHandler {
  return async (req, res, parsedBody) => {
    const requestServer = createRequestServer();
    const transport = createTransport();
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      void Promise.allSettled([transport.close(), requestServer.close()]);
    };

    res.once("close", close);
    try {
      await requestServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (error) {
      close();
      throw error;
    }
  };
}

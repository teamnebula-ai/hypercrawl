import type { IncomingMessage, ServerResponse } from "node:http";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { GatedHandler } from "./auth-gate.js";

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

const NO_TENANT_BODY = JSON.stringify({
  jsonrpc: "2.0",
  error: { code: -32003, message: "authenticated user has no active tenant" },
  id: null,
});

export interface McpUserTenantOptions {
  /** A Firebase UID's active tenant, or null when the user has none. */
  resolveUserTenant: (uid: string) => Promise<string | null>;
  /** Runs `fn` with `tenantId` as the ambient request tenant. */
  runWithTenant: <T>(tenantId: string, fn: () => T) => T;
  /** The UID the auth gate attributes to the shared service token. */
  serviceUid: string;
}

/**
 * Run each MCP request under the caller's tenant.
 *
 * A Firebase user resolves through `users.active_tenant_id`. A user with no active
 * tenant gets 403 instead of silently acting as the process tenant. The shared
 * service token and the loopback bypass have no user row, so they keep the process
 * tenant, which is how the service caller behaved before per-request tenancy.
 */
export function withMcpUserTenant(handler: GatedHandler, opts: McpUserTenantOptions): GatedHandler {
  return async (req, res, parsedBody, uid) => {
    if (!uid || uid === opts.serviceUid) {
      await handler(req, res, parsedBody, uid);
      return;
    }
    const tenantId = await opts.resolveUserTenant(uid);
    if (!tenantId) {
      res.statusCode = 403;
      res.setHeader("content-type", "application/json");
      res.end(NO_TENANT_BODY);
      return;
    }
    await opts.runWithTenant(tenantId, () => handler(req, res, parsedBody, uid));
  };
}

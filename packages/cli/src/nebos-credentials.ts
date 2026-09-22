import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { NebosCredentialStore, brokerOwner } from "@hypercrawl/registry";

export function createNebosCredentialHandler(store = new NebosCredentialStore()) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const secret = process.env.HYPERCRAWL_PROVISIONING_TOKEN;
    const presented = Buffer.from(req.headers.authorization ?? "");
    const expected = Buffer.from(`Bearer ${secret ?? ""}`);
    if (!secret || presented.length !== expected.length || !timingSafeEqual(presented, expected)) return reply(401, { error: "unauthorized" });
    if (req.method !== "POST") return reply(405, { error: "method_not_allowed" });
    try {
      let body = "";
      for await (const chunk of req) {
        body += chunk.toString();
        if (Buffer.byteLength(body) > 4096) return reply(413, { error: "body_too_large" });
      }
      const input = JSON.parse(body);
      const owner = { tenantId: input.tenantId, actorId: input.actorId };
      brokerOwner(owner);
      switch (req.url) {
        case "/internal/mcp-credentials": {
          const result = await store.create(owner, input.name, input.requestId);
          if (result.duplicate) return reply(409, { error: "credential_already_created", id: result.id });
          const { duplicate: _, ...credential } = result;
          return reply(201, credential);
        }
        case "/internal/mcp-credentials/list": return reply(200, { keys: await store.list(owner) });
        case "/internal/mcp-credentials/revoke":
          if (typeof input.id !== "string" || !/^[0-9a-f-]{36}$/i.test(input.id)) return reply(400, { error: "invalid_id" });
          return await store.revoke(owner, input.id) ? reply(200, { revoked: true }) : reply(404, { error: "not_found" });
        case "/internal/mcp-credentials/revoke-all": return reply(200, { revoked: await store.revoke(owner) });
        default: return reply(404, { error: "not_found" });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      return reply(["invalid_owner", "invalid_input"].includes(message) || error instanceof SyntaxError ? 400 : 503, { error: "credential_request_failed" });
    }
  };
}

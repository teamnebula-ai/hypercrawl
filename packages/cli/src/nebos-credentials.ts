import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { NebosCredentialStore, brokerOwner } from "@hypercrawl/registry";

export function assertBrokerAuthConfiguration() {
  if (process.env.HYPERCRAWL_PROVISIONING_TOKEN && process.env.HYPERCRAWL_AUTH_DISABLED === "1") {
    throw new Error("Personal credential provisioning requires HYPERCRAWL_AUTH_DISABLED=0");
  }
}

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
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > 4096) return reply(413, { error: "body_too_large" });
        chunks.push(bytes);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!input || typeof input !== "object" || Array.isArray(input)) return reply(400, { error: "invalid_input" });
      const owner = { tenantId: input.tenantId, actorId: input.actorId };
      brokerOwner(owner);
      switch (req.url) {
        case "/internal/mcp-credentials": {
          if (input.neverExpires !== undefined && typeof input.neverExpires !== "boolean") return reply(400, { error: "invalid_input" });
          const result = await store.create(owner, input.name, input.requestId, input.neverExpires ?? false);
          if (result.duplicate) return reply(409, { error: "credential_already_created", id: result.id });
          const { duplicate: _, ...credential } = result;
          return reply(201, credential);
        }
        case "/internal/mcp-credentials/list": return reply(200, { keys: await store.list(owner) });
        case "/internal/mcp-credentials/revoke":
          if (typeof input.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id)) return reply(400, { error: "invalid_id" });
          return await store.revoke(owner, input.id) ? reply(200, { revoked: true }) : reply(404, { error: "not_found" });
        case "/internal/mcp-credentials/make-permanent":
          if (typeof input.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id)) return reply(400, { error: "invalid_id" });
          return await store.makePermanent(owner, input.id) ? reply(200, { permanent: true }) : reply(404, { error: "not_found" });
        case "/internal/mcp-credentials/revoke-all": return reply(200, { revoked: await store.revoke(owner) });
        default: return reply(404, { error: "not_found" });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      return reply(["invalid_owner", "invalid_input"].includes(message) || error instanceof SyntaxError ? 400 : 503, { error: "credential_request_failed" });
    }
  };
}

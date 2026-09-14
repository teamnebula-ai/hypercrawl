import { expect, it } from "vitest";
import { currentTenant } from "@hypercrawl/mcp-server";
import { withFirebaseAuth } from "./auth-gate.js";
import { withMcpTenant } from "./http-mcp-handler.js";

it("isolates verified Firebase callers across overlapping HTTP requests", async () => {
  const seen: Record<string, string | undefined> = {};
  const handler = withFirebaseAuth(
    { verify: async token => ({ uid: token }), sharedToken: "service-token" },
    withMcpTenant(async (_req, _res, _body, uid) => {
      await new Promise(resolve => setTimeout(resolve, 5));
      seen[uid!] = currentTenant();
    }, "service-tenant"),
  );
  await Promise.all(["alice", "bob", "service-token"].map(token => handler(
    { headers: { authorization: `Bearer ${token}` } } as never, {} as never, {},
  )));
  expect(seen).toEqual({ alice: "firebase:alice", bob: "firebase:bob", "svc:shared-token": "service-tenant" });
  expect(currentTenant()).toBeUndefined();
});

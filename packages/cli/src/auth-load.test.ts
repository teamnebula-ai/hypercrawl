import { describe, expect, it, vi } from "vitest";
import { authLoad } from "./session.js";
import { requestTenantEnv } from "./request-tenant-env.js";
import { runWithTenant } from "@hypercrawl/mcp-server";
const io = vi.hoisted(() => ({ getSession: vi.fn(async (tenant: string, _domain: string) => ({ cookies: [{ tenant }], origins: [] })) }));
vi.mock("@hypercrawl/registry", async (original) => ({ ...(await original<typeof import("@hypercrawl/registry")>()), getSession: io.getSession }));
describe("CLI stored browser session lookup", () => {
  it("looks up the host under the request tenant without mutating process defaults", async () => {
    const env = { HYPERCRAWL_TENANT_ID: "default" };
    const states = await Promise.all(["A", "B"].map(tenant => runWithTenant(tenant, () => authLoad(requestTenantEnv(env), "www.example.com"))));
    expect(states).toEqual([{ cookies: [{ tenant: "A" }], origins: [] }, { cookies: [{ tenant: "B" }], origins: [] }]);
    expect(io.getSession.mock.calls).toEqual([["A", "www.example.com"], ["B", "www.example.com"]]);
    expect(env.HYPERCRAWL_TENANT_ID).toBe("default");
  });
});

import { describe, expect, it, vi } from "vitest";
import { authLoad } from "./session.js";
import { requestTenantEnv } from "./request-tenant-env.js";
import { runWithTenant } from "@hypercrawl/mcp-server";
const savedAt = new Date("2026-10-13T00:00:00.000Z");
const io = vi.hoisted(() => ({
  getSessions: vi.fn(async (tenant: string, domain: string) => [{
    domain, account: "", updatedAt: savedAt, failedAt: null, profileSeededAt: null,
    state: { cookies: [{ tenant }], origins: [] },
  }]),
}));
vi.mock("@hypercrawl/registry", async (original) => ({ ...(await original<typeof import("@hypercrawl/registry")>()), getSessions: io.getSessions }));
describe("CLI stored browser session lookup", () => {
  it("looks up the host under the request tenant without mutating process defaults", async () => {
    const env = { HYPERCRAWL_TENANT_ID: "default" };
    const states = await Promise.all(["A", "B"].map(tenant => runWithTenant(tenant, () => authLoad(requestTenantEnv(env), "www.example.com"))));
    expect(states).toEqual([
      { cookies: [{ tenant: "A" }], origins: [], savedAt: "2026-10-13T00:00:00.000Z" },
      { cookies: [{ tenant: "B" }], origins: [], savedAt: "2026-10-13T00:00:00.000Z" },
    ]);
    expect(io.getSessions.mock.calls).toEqual([["A", "www.example.com"], ["B", "www.example.com"]]);
    expect(env.HYPERCRAWL_TENANT_ID).toBe("default");
  });
});

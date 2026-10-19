import { afterEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerScheduleTools, type ScheduleToolsDeps } from "./schedule-tools.js";

const id = "33333333-3333-4333-8333-333333333333";
const handles: Array<{ client: Client; server: McpServer }> = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(handles.splice(0).map(async ({ client, server }) => { await client.close(); await server.close(); })); });
function fakes(overrides: Partial<ScheduleToolsDeps> = {}): ScheduleToolsDeps {
  const view = { id, cron: "0 * * * *", timezone: "UTC", runKind: "crawl", enabled: true, nextRunAt: "2026-06-01T00:00:00.000Z", runInput: "fixture-private" };
  return { tenantId: "A", knownKinds: ["crawl"], createSchedule: vi.fn(async () => view), listSchedules: vi.fn(async () => [view]),
    setScheduleEnabled: vi.fn(async (_t: string, _id: string, enabled: boolean) => ({ ...view, enabled })),
    deleteSchedule: vi.fn(async () => 1), onError: vi.fn(), ...overrides };
}
async function connect(deps: ScheduleToolsDeps) {
  const server = new McpServer({ name: "schedule-test", version: "0" }); registerScheduleTools(server, deps);
  const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: "caller", version: "0" });
  handles.push({ client, server }); await Promise.all([server.connect(a), client.connect(b)]); return client;
}
function output(reply: Awaited<ReturnType<Client["callTool"]>>) {
  return { error: reply.isError === true, text: (reply.content as Array<{ text?: string }>)[0]?.text ?? "" };
}

describe("schedule MCP controllers", () => {
  it("passes all supplied fields including disabled state and projects private inputs away", async () => {
    const deps = fakes(), client = await connect(deps);
    const result = output(await client.callTool({ name: "hypercrawl_schedule_create", arguments: { cron: "0 * * * *", kind: "crawl", input: { url: "https://example.test" }, timezone: "Asia/Kolkata", enabled: false } }));
    expect(deps.createSchedule).toHaveBeenCalledWith("A", { cron: "0 * * * *", runKind: "crawl", runInput: { url: "https://example.test" }, timezone: "Asia/Kolkata", enabled: false });
    expect(result.error).toBe(false); expect(JSON.parse(result.text).id).toBe(id); expect(result.text).not.toContain("fixture-private");
    const list = output(await client.callTool({ name: "hypercrawl_schedule_list", arguments: { limit: 7 } }));
    expect(deps.listSchedules).toHaveBeenCalledWith("A", 7); expect(JSON.parse(list.text)).toHaveLength(1); expect(list.text).not.toContain("fixture-private");
  });

  it("resolves scope for each create and list call and omits absent optional fields", async () => {
    let tenant = "A"; const deps = fakes({ tenantId: () => tenant }), client = await connect(deps);
    await client.callTool({ name: "hypercrawl_schedule_create", arguments: { cron: "0 * * * *", kind: "crawl" } }); tenant = "B";
    await client.callTool({ name: "hypercrawl_schedule_list", arguments: {} });
    expect(deps.createSchedule).toHaveBeenCalledWith("A", { cron: "0 * * * *", runKind: "crawl" });
    expect(deps.listSchedules).toHaveBeenCalledWith("B", undefined);
  });

  it("rejects unknown kinds without creating a schedule", async () => {
    const deps = fakes(), client = await connect(deps);
    expect(output(await client.callTool({ name: "hypercrawl_schedule_create", arguments: { cron: "0 * * * *", kind: "constructor" } })).error).toBe(true);
    expect(deps.createSchedule).not.toHaveBeenCalled();
  });

  it.each(["", () => { throw new Error("fixture-private-scope"); }])("denies invalid scope %j before any store operation", async (tenantId) => {
    const deps = fakes({ tenantId }), client = await connect(deps);
    for (const [name, args] of [["hypercrawl_schedule_create", { cron: "0 * * * *", kind: "crawl" }], ["hypercrawl_schedule_list", {}]] as const) {
      expect(output(await client.callTool({ name, arguments: args }))).toEqual({ error: true, text: `${name} failed` });
    }
    expect(deps.createSchedule).not.toHaveBeenCalled(); expect(deps.listSchedules).not.toHaveBeenCalled();
  });

  it("keeps create and list SQL failures internal while notifying the observer", async () => {
    const error = new Error("Failed query params: fixture-private-input"), fail = vi.fn(async () => { throw error; });
    const deps = fakes({ createSchedule: fail, listSchedules: fail }), client = await connect(deps);
    for (const [name, args] of [["hypercrawl_schedule_create", { cron: "0 * * * *", kind: "crawl" }], ["hypercrawl_schedule_list", {}]] as const) {
      expect(output(await client.callTool({ name, arguments: args }))).toEqual({ error: true, text: `${name} failed` });
      expect(deps.onError).toHaveBeenCalledWith(error, name);
    }
  });

  it.each([0, -1, 101, 1.5])("rejects invalid list limit %j before the store", async (limit) => {
    const deps = fakes(), client = await connect(deps);
    expect(output(await client.callTool({ name: "hypercrawl_schedule_list", arguments: { limit } })).error).toBe(true);
    expect(deps.listSchedules).not.toHaveBeenCalled();
  });

  it("pauses and resumes a schedule in the caller's tenant", async () => {
    const deps = fakes(), client = await connect(deps);
    const paused = output(await client.callTool({ name: "hypercrawl_schedule_set_enabled", arguments: { scheduleId: id, enabled: false } }));
    expect(deps.setScheduleEnabled).toHaveBeenCalledWith("A", id, false);
    expect(paused.error).toBe(false); expect(JSON.parse(paused.text).enabled).toBe(false); expect(paused.text).not.toContain("fixture-private");
  });

  it("reports a missing schedule as an error instead of a success", async () => {
    const deps = fakes({ setScheduleEnabled: vi.fn(async () => null) }), client = await connect(deps);
    const reply = output(await client.callTool({ name: "hypercrawl_schedule_set_enabled", arguments: { scheduleId: id, enabled: true } }));
    expect(reply.error).toBe(true); expect(reply.text).toContain("not found");
  });

  it("deletes a schedule in the caller's tenant and fails loudly when it is missing", async () => {
    let tenant = "A"; const deleteSchedule = vi.fn(async (t: string) => (t === "A" ? 1 : 0));
    const client = await connect(fakes({ tenantId: () => tenant, deleteSchedule }));
    const done = output(await client.callTool({ name: "hypercrawl_schedule_delete", arguments: { scheduleId: id } }));
    expect(deleteSchedule).toHaveBeenCalledWith("A", id); expect(JSON.parse(done.text)).toEqual({ scheduleId: id, deleted: true });
    tenant = "B";
    const missing = output(await client.callTool({ name: "hypercrawl_schedule_delete", arguments: { scheduleId: id } }));
    expect(deleteSchedule).toHaveBeenLastCalledWith("B", id); expect(missing.error).toBe(true); expect(missing.text).toContain("not found");
  });
});

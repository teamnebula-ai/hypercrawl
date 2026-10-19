import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile, chmod, symlink, rm, stat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readToolCatalog, refreshToolCatalog, type ToolCatalog } from "./collector-mcp-remote.js";
const catalog: ToolCatalog = { serverInfo: {name:"hypercrawl",version:"test"}, tools:[{name:"hypercrawl_linkedin_read",inputSchema:{type:"object"}}] };
const closes: Array<() => Promise<unknown>>=[];
afterEach(async()=>{for(const close of closes.splice(0))await close();});
describe("private discovered catalog", () => {
  it("refreshes atomically with owned 0600 mode and closes discovery", async () => {
    const dir = await mkdtemp(join(tmpdir(), "catalog-refresh-test-")); closes.push(() => rm(dir, { recursive: true, force: true }));
    const client = { getServerVersion: () => catalog.serverInfo, listTools: vi.fn(async () => ({ tools: catalog.tools })), close: vi.fn(async () => {}) };
    const path = join(dir, "catalog.json");
    await refreshToolCatalog("/synthetic/config", path, async () => client as never);
    expect((await stat(path)).mode & 0o777).toBe(0o600); expect(await readToolCatalog(path)).toEqual(catalog);
    expect(await readdir(dir)).toEqual(["catalog.json"]); expect(client.close).toHaveBeenCalledOnce();
  });
  it("checks ownership/mode, symlinks and real catalog shape", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-catalog-test-")); closes.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "catalog.json"); await writeFile(path, JSON.stringify(catalog), { mode: 0o600 });
    expect(await readToolCatalog(path)).toEqual(catalog);
    await chmod(path, 0o644); await expect(readToolCatalog(path)).rejects.toThrow();
    await chmod(path, 0o600); await symlink(path, join(dir, "link")); await expect(readToolCatalog(join(dir, "link"))).rejects.toThrow();
    await writeFile(path, JSON.stringify({ ...catalog, tools: [catalog.tools[0], catalog.tools[0]] })); await expect(readToolCatalog(path)).rejects.toThrow();
  });
});

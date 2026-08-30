import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@hypercrawl/db";
import { buildRunSeams, type RunStores } from "./run-wiring.js";

describe("buildRunSeams", () => {
  it("uses a tenant-scoped app transaction for request-facing stores", async () => {
    const serviceEnqueue = vi.fn();
    const scopedEnqueue = vi.fn().mockResolvedValue({ id: "run-1", status: "queued", kind: "crawl" });
    const serviceStores = { runStore: { enqueue: serviceEnqueue } } as unknown as RunStores;
    const scopedStores = { runStore: { enqueue: scopedEnqueue } } as unknown as RunStores;
    const tx = {} as Db;
    const tenantContext = vi.fn(async (tenantId: string, fn: (db: Db) => Promise<unknown>) => fn(tx));
    const storeFactory = vi.fn().mockReturnValue(scopedStores);

    const seams = buildRunSeams(
      serviceStores,
      "tenant-a",
      { crawl: vi.fn() },
      tenantContext as never,
      storeFactory
    );
    await seams.enqueueRun("tenant-a", "crawl", { url: "https://example.test" });

    expect(tenantContext).toHaveBeenCalledWith("tenant-a", expect.any(Function));
    expect(storeFactory).toHaveBeenCalledWith(tx);
    expect(scopedEnqueue).toHaveBeenCalledWith("tenant-a", "crawl", {
      url: "https://example.test",
    });
    expect(serviceEnqueue).not.toHaveBeenCalled();
  });

  it("keeps database URLs out of the systemd unit and provisions a non-superuser login", async () => {
    const root = new URL("../../../", import.meta.url);
    const [startup, provision] = await Promise.all([
      readFile(new URL("deploy/gcp/vm-startup.sh", root), "utf8"),
      readFile(new URL("deploy/gcp/provision-db.sh", root), "utf8"),
    ]);

    expect(startup).toContain("EnvironmentFile=/etc/hypercrawl/hypercrawl.env");
    expect(startup).not.toMatch(/^Environment=(?:APP_)?DATABASE_URL=/m);
    expect(provision).toContain("LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT");
    expect(provision).not.toContain("LOGIN SUPERUSER");
  });
});

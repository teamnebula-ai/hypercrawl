/**
 * Per-request tenant context. The MCP server bakes one process-wide tenant at
 * construction; this AsyncLocalStorage carries a per-request tenant so the same
 * handlers can serve many tenants. currentTenant() is undefined outside a run
 * (the caller then falls back to the process default), and survives async
 * continuations.
 */

import { describe, it, expect } from "vitest";
import { runWithTenant, currentTenant } from "./tenant-context.js";

describe("tenant-context", () => {
  it("is undefined outside a run", () => {
    expect(currentTenant()).toBeUndefined();
  });

  it("exposes the tenant inside a run", async () => {
    await runWithTenant("acme", async () => {
      expect(currentTenant()).toBe("acme");
    });
    expect(currentTenant()).toBeUndefined(); // cleared after
  });

  it("survives async continuations (await boundaries)", async () => {
    await runWithTenant("acme", async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 1));
      expect(currentTenant()).toBe("acme");
    });
  });

  it("nests: inner wins, outer restores", async () => {
    await runWithTenant("outer", async () => {
      expect(currentTenant()).toBe("outer");
      await runWithTenant("inner", async () => {
        expect(currentTenant()).toBe("inner");
      });
      expect(currentTenant()).toBe("outer");
    });
  });

  it("isolates concurrent runs", async () => {
    const seen: string[] = [];
    await Promise.all([
      runWithTenant("a", async () => {
        await new Promise((r) => setTimeout(r, 5));
        seen.push(currentTenant()!);
      }),
      runWithTenant("b", async () => {
        seen.push(currentTenant()!);
      }),
    ]);
    expect(seen.sort()).toEqual(["a", "b"]);
  });
});

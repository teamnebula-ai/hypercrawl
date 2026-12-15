/**
 * Playwright's browser.close() can fail to settle after the browser has in fact gone
 * (seen with several closed contexts that each had a CDP session: the process exits and
 * "disconnected" fires, but close() never resolves). Retiring a browser and closing the
 * pool must not hang on that. Fakes only.
 */
import { describe, expect, it } from "vitest";
import { BrowserPool, type PoolableBrowser } from "./browser-pool.js";

/** close() kills the browser (isConnected -> false) but its promise never settles. */
class StuckCloseBrowser implements PoolableBrowser {
  connected = true;
  close(): Promise<void> {
    this.connected = false;
    return new Promise<void>(() => {});
  }
  isConnected(): boolean {
    return this.connected;
  }
}

const within = <T>(p: Promise<T>, ms: number): Promise<T | "timeout"> =>
  Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms))]);

describe("BrowserPool — a close() that never settles", () => {
  it("pool.close() resolves once the browser is gone", async () => {
    const pool = new BrowserPool(async () => new StuckCloseBrowser(), { maxConcurrency: 1 });
    await (await pool.acquire()).release(true);
    expect(await within(pool.close(), 2000)).not.toBe("timeout");
  });

  it("a retiring release resolves once the browser is gone", async () => {
    const pool = new BrowserPool(async () => new StuckCloseBrowser(), { maxConcurrency: 1, maxUses: 1 });
    const lease = await pool.acquire();
    expect(await within(lease.release(true), 2000)).not.toBe("timeout");
    // And the slot is free again.
    const next = await within(pool.acquire(), 2000);
    expect(next).not.toBe("timeout");
  });
});

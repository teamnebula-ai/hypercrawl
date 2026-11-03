import { describe, it, expect, vi } from "vitest";
import { gotoWithFallback, NETWORKIDLE_ATTEMPT_MS, type NavigablePage } from "./browser.js";

/** A Playwright-shaped TimeoutError (name === "TimeoutError"). */
function timeoutError(): Error {
  const err = new Error("page.goto: Timeout 30000ms exceeded.");
  err.name = "TimeoutError";
  return err;
}

describe("gotoWithFallback", () => {
  it("navigates once when the requested wait strategy succeeds", async () => {
    const goto = vi.fn().mockResolvedValue(undefined);
    const page: NavigablePage = { goto };
    await gotoWithFallback(page, "https://x.test", { waitUntil: "networkidle", timeout: 30000 });
    expect(goto).toHaveBeenCalledTimes(1);
    expect(goto).toHaveBeenCalledWith("https://x.test", {
      waitUntil: "networkidle",
      timeout: NETWORKIDLE_ATTEMPT_MS,
    });
  });

  it("caps the networkidle attempt below the full timeout so MCP budgets survive fallback", async () => {
    const goto = vi.fn().mockResolvedValue(undefined);
    const page: NavigablePage = { goto };
    await gotoWithFallback(page, "https://x.test", { waitUntil: "networkidle", timeout: 60_000 });
    expect(goto).toHaveBeenCalledWith("https://x.test", {
      waitUntil: "networkidle",
      timeout: NETWORKIDLE_ATTEMPT_MS,
    });
  });

  it("falls back to domcontentloaded when an explicit networkidle navigation times out", async () => {
    const goto = vi
      .fn()
      .mockRejectedValueOnce(timeoutError())
      .mockResolvedValueOnce(undefined);
    const page: NavigablePage = { goto };
    await gotoWithFallback(page, "https://ads.test", { waitUntil: "networkidle", timeout: 30000 });
    expect(goto).toHaveBeenCalledTimes(2);
    expect(goto.mock.calls[0]![1]).toEqual({
      waitUntil: "networkidle",
      timeout: NETWORKIDLE_ATTEMPT_MS,
    });
    expect(goto).toHaveBeenLastCalledWith("https://ads.test", {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
  });

  it("does NOT fall back for non-networkidle waits — the timeout propagates", async () => {
    const goto = vi.fn().mockRejectedValue(timeoutError());
    const page: NavigablePage = { goto };
    await expect(
      gotoWithFallback(page, "https://slow.test", { waitUntil: "domcontentloaded", timeout: 30000 }),
    ).rejects.toThrow(/Timeout/);
    expect(goto).toHaveBeenCalledTimes(1);
  });

  it("propagates non-timeout navigation errors unchanged (DNS, connection refused)", async () => {
    const err = new Error("net::ERR_NAME_NOT_RESOLVED");
    const goto = vi.fn().mockRejectedValue(err);
    const page: NavigablePage = { goto };
    await expect(
      gotoWithFallback(page, "https://nope.test", { waitUntil: "networkidle", timeout: 30000 }),
    ).rejects.toThrow(/ERR_NAME_NOT_RESOLVED/);
    expect(goto).toHaveBeenCalledTimes(1);
  });

  it("propagates the fallback's own failure if domcontentloaded also fails", async () => {
    const goto = vi
      .fn()
      .mockRejectedValueOnce(timeoutError())
      .mockRejectedValueOnce(new Error("net::ERR_CONNECTION_RESET"));
    const page: NavigablePage = { goto };
    await expect(
      gotoWithFallback(page, "https://flaky.test", { waitUntil: "networkidle", timeout: 30000 }),
    ).rejects.toThrow(/ERR_CONNECTION_RESET/);
    expect(goto).toHaveBeenCalledTimes(2);
  });
});

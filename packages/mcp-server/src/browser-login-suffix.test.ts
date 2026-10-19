import { describe, it, expect, vi } from "vitest";
import { saveBrowserLogin } from "./browser-login.js";

function storeWith(url: string) {
  return {
    get: () => ({ driver: { currentUrl: () => url }, drivable: { page: {} } }),
  } as never;
}

describe("saveBrowserLogin public suffixes", () => {
  it("refuses a bare public suffix before reading any cookies", async () => {
    const save = vi.fn(async () => ({ domain: "co.uk", cookieCount: 0 }));
    await expect(saveBrowserLogin(storeWith("https://co.uk/"), "s", "t", "co.uk", save))
      .rejects.toThrow(/public suffix/);
    expect(save).not.toHaveBeenCalled();
  });

  it("refuses a single-label host", async () => {
    const save = vi.fn(async () => ({ domain: "localhost", cookieCount: 0 }));
    await expect(saveBrowserLogin(storeWith("https://localhost/"), "s", "t", "localhost", save))
      .rejects.toThrow(/public suffix|domain/);
    expect(save).not.toHaveBeenCalled();
  });
});

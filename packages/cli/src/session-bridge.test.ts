import { beforeEach, describe, expect, it, vi } from "vitest";

const { putSession } = vi.hoisted(() => ({ putSession: vi.fn() }));

vi.mock("@hypercrawl/registry", () => ({
  getSession: vi.fn(),
  listSessions: vi.fn(),
  putSession,
}));

import { authSaveFromBridge } from "./session.js";

describe("authSaveFromBridge", () => {
  beforeEach(() => {
    putSession.mockReset();
  });

  it("uses the serve process bridge instead of opening a second listener", async () => {
    const callExtension = vi.fn().mockResolvedValue([
      {
        name: "li_at",
        value: "session-token",
        domain: ".linkedin.com",
        path: "/",
        expires: 1_800_000_000,
        httpOnly: true,
        secure: true,
        sameSite: "None",
      },
    ]);

    const result = await authSaveFromBridge(
      { HYPERCRAWL_TENANT_ID: "r2h" },
      "linkedin.com",
      { callExtension },
    );

    expect(result).toEqual({ domain: "linkedin.com", cookieCount: 1 });
    expect(callExtension).toHaveBeenCalledWith({
      type: "cookies.pull",
      domain: "linkedin.com",
    });
    expect(putSession).toHaveBeenCalledWith("r2h", "linkedin.com", {
      cookies: [
        {
          name: "li_at",
          value: "session-token",
          domain: ".linkedin.com",
          path: "/",
          expires: 1_800_000_000,
          httpOnly: true,
          secure: true,
          sameSite: "None",
        },
      ],
      origins: [],
    });
  });
});

import { describe, expect, it } from "vitest";
import { formatCliFailure } from "./errors.js";

describe("formatCliFailure", () => {
  it.each([
    new Error("apiKey=sk-live-sensitive"),
    new TypeError("password=hunter2"),
    { token: "bearer-sensitive", nested: { secret: "value" } },
    "DATABASE_URL=postgres://user:password@example.test/db",
  ])("never renders arbitrary error payloads", (error) => {
    const output = formatCliFailure(error);
    expect(output).toMatch(/^hypercrawl: (Error|TypeError): command failed$/);
    expect(output).not.toContain("sensitive");
    expect(output).not.toContain("hunter2");
    expect(output).not.toContain("password@example");
  });

  it("rejects attacker-controlled error names", () => {
    const error = new Error("safe");
    error.name = "TokenError: sk-live-sensitive";
    expect(formatCliFailure(error)).toBe("hypercrawl: Error: command failed");
  });
});

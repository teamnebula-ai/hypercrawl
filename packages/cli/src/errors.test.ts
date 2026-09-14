import { describe, expect, it } from "vitest";
import { formatCliFailure, OperatorError } from "./errors.js";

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

describe("formatCliFailure — operator-facing messages", () => {
  it("renders an OperatorError verbatim: messages WE author are safe to show", () => {
    // The redaction above exists so an arbitrary throw cannot print a payload.
    // Applied to our own usage text it turned every CLI failure into
    // "command failed", which is why `hypercrawl --help` looked like a crash.
    expect(formatCliFailure(new OperatorError("unknown option '--bogus'"), {})).toBe(
      "hypercrawl: unknown option '--bogus'",
    );
  });

  it("still redacts a non-operator error even when its message looks harmless", () => {
    expect(formatCliFailure(new Error("apiKey=sk-live-sensitive"), {})).toBe(
      "hypercrawl: Error: command failed",
    );
  });

  it("HYPERCRAWL_DEBUG_ERRORS=1 prints the underlying error, as documented", () => {
    const out = formatCliFailure(new TypeError("boom in the widget"), {
      HYPERCRAWL_DEBUG_ERRORS: "1",
    });
    expect(out).toContain("TypeError");
    expect(out).toContain("boom in the widget");
  });

  it("HYPERCRAWL_DEBUG_ERRORS is off unless explicitly set", () => {
    for (const v of [undefined, "", "0", "false"]) {
      expect(formatCliFailure(new Error("secret-payload"), { HYPERCRAWL_DEBUG_ERRORS: v })).toBe(
        "hypercrawl: Error: command failed",
      );
    }
  });

  it("an OperatorError cannot smuggle a payload through a forged name", () => {
    const e = new OperatorError("safe text");
    e.name = "TokenError: sk-live-sensitive";
    expect(formatCliFailure(e, {})).toBe("hypercrawl: safe text");
  });
});

import { describe, expect, it } from "vitest";
import { CliError, DEBUG_ERRORS_ENV, formatCliFailure, OperatorError } from "./errors.js";

describe("formatCliFailure", () => {
  it.each([
    new Error("apiKey=sk-live-sensitive"),
    new TypeError("password=hunter2"),
    { token: "bearer-sensitive", nested: { secret: "value" } },
    "DATABASE_URL=postgres://user:password@example.test/db",
  ])("never renders arbitrary error payloads", (error) => {
    const output = formatCliFailure(error, {});
    expect(output).toMatch(/^hypercrawl: (Error|TypeError): command failed \(set /);
    expect(output).not.toContain("sensitive");
    expect(output).not.toContain("hunter2");
    expect(output).not.toContain("password@example");
  });

  it("rejects attacker-controlled error names", () => {
    const error = new Error("safe");
    error.name = "TokenError: sk-live-sensitive";
    expect(formatCliFailure(error, {})).toContain("hypercrawl: Error: command failed");
    expect(formatCliFailure(error, {})).not.toContain("sensitive");
  });

  it("points the operator at the opt-in debug switch", () => {
    expect(formatCliFailure(new Error("boom"), {})).toContain(`set ${DEBUG_ERRORS_ENV}=1`);
  });

  it("renders messages this codebase authored, verbatim", () => {
    const usage = "usage: hypercrawl apikey create --tenant <id> --user <id> --name <label>";
    expect(formatCliFailure(new CliError(usage), {})).toBe(`hypercrawl: ${usage}`);
  });

  it("keeps a CliError readable without the debug switch", () => {
    // The regression this whole change exists for: a deliberate diagnosis must
    // not be flattened into "command failed".
    const output = formatCliFailure(new CliError("no user 'alice' exists"), {});
    expect(output).not.toContain("command failed");
    expect(output).toContain("no user 'alice' exists");
  });

  it("detects a CliError from a duplicated module copy via its marker", () => {
    const foreign = Object.assign(new Error("usage: something"), { isCliError: true });
    expect(formatCliFailure(foreign, {})).toBe("hypercrawl: usage: something");
  });

  it("prints the underlying error only when the operator opts in", () => {
    const output = formatCliFailure(new Error("fk violation detail"), {
      [DEBUG_ERRORS_ENV]: "1",
    });
    expect(output).toContain("fk violation detail");
  });

  it("stays redacted for any value other than exactly '1'", () => {
    for (const value of ["0", "true", "", undefined]) {
      const output = formatCliFailure(new Error("leak-me"), { [DEBUG_ERRORS_ENV]: value });
      expect(output).not.toContain("leak-me");
    }
  });

  it("does not throw on a circular non-Error payload under debug", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => formatCliFailure(circular, { [DEBUG_ERRORS_ENV]: "1" })).not.toThrow();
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


  it("HYPERCRAWL_DEBUG_ERRORS=1 prints the underlying error, as documented", () => {
    const out = formatCliFailure(new TypeError("boom in the widget"), {
      HYPERCRAWL_DEBUG_ERRORS: "1",
    });
    expect(out).toContain("TypeError");
    expect(out).toContain("boom in the widget");
  });


  it("an OperatorError cannot smuggle a payload through a forged name", () => {
    const e = new OperatorError("safe text");
    e.name = "TokenError: sk-live-sensitive";
    expect(formatCliFailure(e, {})).toBe("hypercrawl: safe text");
  });
});

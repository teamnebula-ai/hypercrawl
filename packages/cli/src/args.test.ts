/**
 * args tests — the CLI's argument front door. Every invocation goes through
 * parseCliArgs, so a throw here breaks the binary for every command including
 * --help, which is exactly what shipped.
 */
import { describe, it, expect } from "vitest";
import { parseCliArgs, usageText, CliUsageError } from "./args.js";

describe("parseCliArgs", () => {
  it("accepts --help and -h", () => {
    // The shipped bug: `help` was not a declared option and node:util parseArgs
    // is strict by default, so `hypercrawl --help` threw
    // TypeError[ERR_PARSE_ARGS_UNKNOWN_OPTION] before any command ran.
    expect(parseCliArgs(["--help"]).values.help).toBe(true);
    expect(parseCliArgs(["-h"]).values.help).toBe(true);
  });

  it("still parses a normal command with its options", () => {
    const { values, positionals } = parseCliArgs(["crawl", "https://x.test", "--format", "html"]);
    expect(positionals).toEqual(["crawl", "https://x.test"]);
    expect(values.format).toBe("html");
  });

  it("names an unknown option in an operator-readable error instead of 'command failed'", () => {
    expect(() => parseCliArgs(["--bogus"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["--bogus"])).toThrow(/--bogus/);
    expect(() => parseCliArgs(["--bogus"])).toThrow(/--help/);
  });

  it("never echoes an option's VALUE back, only its name", () => {
    // `hypercrawl --token=sk-live-secret` is a plausible typo, and node's own
    // parseArgs message quotes the whole `--token=sk-live-secret` token. Echoing
    // that would print a credential to stderr and into any captured log.
    let message = "";
    try {
      parseCliArgs(["--token=sk-live-secret"]);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("--token");
    expect(message).not.toContain("sk-live-secret");
  });

  it("usageText lists the commands", () => {
    const usage = usageText();
    expect(usage).toContain("hypercrawl <command>");
    expect(usage).toContain("crawl");
    expect(usage).toContain("serve");
    expect(usage).toContain("apikey create");
  });
});

describe("usage text and the LLM opt-in", () => {
  it("says generate and agent need HYPERCRAWL_LLM=1, not only a key", () => {
    const lines = usageText().split("\n");
    for (const cmd of ["generate <url>", "agent <start-url>"]) {
      const line = lines.find((l) => l.trim().startsWith(cmd));
      expect(line, cmd).toMatch(/HYPERCRAWL_LLM=1/);
    }
  });
});

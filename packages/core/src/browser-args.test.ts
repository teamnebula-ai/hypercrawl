import { describe, it, expect } from "vitest";
import { serverBrowserArgs } from "./browser.js";

describe("serverBrowserArgs", () => {
  it("returns empty array when env is empty", () => {
    expect(serverBrowserArgs({})).toEqual([]);
  });

  it("returns sandbox flags when HYPERCRAWL_BROWSER_NOSANDBOX=1", () => {
    expect(serverBrowserArgs({ HYPERCRAWL_BROWSER_NOSANDBOX: "1" })).toEqual([
      "--no-sandbox",
      "--disable-dev-shm-usage",
    ]);
  });

  it("returns sandbox flags for any non-empty string value", () => {
    expect(serverBrowserArgs({ HYPERCRAWL_BROWSER_NOSANDBOX: "true" })).toEqual([
      "--no-sandbox",
      "--disable-dev-shm-usage",
    ]);
  });

  it("returns empty array when HYPERCRAWL_BROWSER_NOSANDBOX is empty string", () => {
    expect(serverBrowserArgs({ HYPERCRAWL_BROWSER_NOSANDBOX: "" })).toEqual([]);
  });

  it("merges with caller-supplied args, caller args first", () => {
    const args = serverBrowserArgs(
      { HYPERCRAWL_BROWSER_NOSANDBOX: "1" },
      ["--disable-gpu"],
    );
    expect(args).toEqual(["--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage"]);
  });

  it("returns caller args unchanged when flag is absent", () => {
    expect(serverBrowserArgs({}, ["--some-flag"])).toEqual(["--some-flag"]);
  });
});

import { describe, expect, it } from "vitest";
import { abDaemonPids, firstSystem, parseAbArgs, treeRssKb } from "./run-lib.js";

describe("parseAbArgs", () => {
  it("needs the agent-browser binary and an output directory, and defaults the rest", () => {
    const a = parseAbArgs(["--agent-browser-bin", "/x/agent-browser", "--out", "/tmp/o"]);
    expect(a).toMatchObject({ bin: "/x/agent-browser", out: "/tmp/o", sections: ["reads", "actions", "bot", "resources"], n: 64, resourceReps: 5 });
    expect(() => parseAbArgs(["--out", "/tmp/o"])).toThrow(/--agent-browser-bin/);
    expect(() => parseAbArgs(["--agent-browser-bin", "/x"])).toThrow(/--out/);
  });

  it("takes a section list and refuses holdout gold", () => {
    expect(parseAbArgs(["--agent-browser-bin", "b", "--out", "o", "--sections", "actions,bot"]).sections).toEqual(["actions", "bot"]);
    expect(() => parseAbArgs(["--agent-browser-bin", "b", "--out", "o", "--sections", "nope"])).toThrow(/section/);
    expect(() => parseAbArgs(["--agent-browser-bin", "b", "--out", "o", "--gold", "/d/holdout/gold.json"])).toThrow(/holdout/);
    expect(() => parseAbArgs(["--agent-browser-bin", "b", "--out", "o", "--gold", "/d/holdout2/gold.json"])).toThrow(/holdout/);
  });

  it("takes the opt-in snapshot sections (not in the default list) and a fixed page list", () => {
    const a = parseAbArgs(["--agent-browser-bin", "b", "--out", "o", "--sections", "snapreads,refactions", "--pages", "/r/read-pages.json"]);
    expect(a.sections).toEqual(["snapreads", "refactions"]);
    expect(a.pages).toBe("/r/read-pages.json");
    expect(parseAbArgs(["--agent-browser-bin", "b", "--out", "o"]).pages).toBeUndefined();
  });
});

describe("firstSystem", () => {
  it("alternates which system goes first, page by page", () => {
    expect([0, 1, 2, 3].map(firstSystem)).toEqual(["hypercrawl", "agent-browser", "hypercrawl", "agent-browser"]);
  });
});

const PS = [
  "  100     1  20000 /opt/ab/bin/agent-browser-darwin-arm64",
  "  101   100 200000 /Browsers/Chrome --remote-debugging-port=0",
  "  102   101 100000 /Browsers/Chrome Helper (Renderer)",
  "  200     1  30000 /opt/ab/bin/agent-browser-darwin-arm64",
  "  300     1   5000 /usr/bin/other",
  "  301   300   7000 /usr/bin/child",
].join("\n");

describe("process tree helpers", () => {
  it("sums RSS (kB) of the roots and all their descendants", () => {
    expect(treeRssKb(PS, [100])).toBe(320000);
    expect(treeRssKb(PS, [100, 200])).toBe(350000);
    expect(treeRssKb(PS, [999])).toBe(0);
  });

  it("finds agent-browser daemon processes by their binary name", () => {
    expect(abDaemonPids(PS)).toEqual([100, 200]);
  });
});

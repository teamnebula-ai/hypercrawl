import { describe, expect, it } from "vitest";
import { parseAcquireResult } from "./arms.js";
import { descendants } from "./mcp-session.js";

const PS = `
    1     0 /sbin/launchd
  100     1 node tsx server
  101   100 node child
  102   101 /x/chrome-headless-shell --headless
  103   102 /x/chrome-headless-shell --type=renderer
  200     1 /x/chrome-headless-shell --unrelated
`;

describe("descendants", () => {
  it("returns the transitive children of a pid and nothing else", () => {
    const d = descendants(PS, 100);
    expect(d.map((x) => x.pid).sort()).toEqual([101, 102, 103]);
  });
  it("is empty for a leaf or an unknown pid", () => {
    expect(descendants(PS, 103)).toEqual([]);
    expect(descendants(PS, 9999)).toEqual([]);
  });
});

describe("acquire path entries", () => {
  it("are truncated so a long rung reason does not bloat every row", () => {
    const long = "x".repeat(400);
    const r = parseAcquireResult({ text: JSON.stringify({ blocked: true, attempts: [{ tier: 5, via: "skip", ok: false, reason: long }] }) });
    expect(r.path[0]!.length).toBeLessThanOrEqual(90);
  });
});

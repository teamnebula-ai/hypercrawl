/**
 * Interactive snapshots of tables (Phase 8 C6): compactAriaSnapshot folds a table row onto
 * one line ("row: 1. | link "upvote" @e37 | link "Title" @e41, ..."). Every control on such a
 * line is listed on its own line; the row's plain text is not.
 */
import { describe, expect, it } from "vitest";
import { renderSnapshot } from "./snapshot-refs.js";

const RAW = [
  "- table [ref=e1]:",
  "  - rowgroup [ref=e2]:",
  "    - row \"1. upvote Quiet harbours of the north (harbours.test) 3 points by ada\" [ref=e3]:",
  "      - cell \"1.\" [ref=e4]",
  "      - cell \"upvote\" [ref=e5]:",
  "        - link \"upvote\" [ref=e6] [cursor=pointer]:",
  "          - /url: vote?id=1",
  "      - cell \"Quiet harbours of the north (harbours.test)\" [ref=e7]:",
  "        - link \"Quiet harbours of the north\" [ref=e8] [cursor=pointer]:",
  "          - /url: https://harbours.test/north",
  "        - text: (",
  "        - link \"harbours.test\" [ref=e9] [cursor=pointer]:",
  "          - /url: from?site=harbours.test",
  "        - text: )",
  "    - row \"2. upvote Tides and timetables\" [ref=e10]:",
  "      - cell \"2.\" [ref=e11]",
  "      - cell \"upvote\" [ref=e12]:",
  "        - link \"upvote\" [ref=e13] [cursor=pointer]:",
  "          - /url: vote?id=2",
  "      - cell \"Tides and timetables\" [ref=e14]:",
  "        - link \"Tides and timetables\" [ref=e15] [cursor=pointer]:",
  "          - /url: https://tides.test/",
].join("\n");

describe("renderSnapshot interactive on folded table rows", () => {
  it("lists every control in a row on its own line", () => {
    const full = renderSnapshot(RAW);
    const s = renderSnapshot(RAW, { interactive: true });
    expect(s.text.split("\n")).toEqual([
      'link "upvote" @e6',
      'link "Quiet harbours of the north" @e8',
      'link "harbours.test" @e9',
      'link "Tides and timetables" @e15',
    ]);
    // the full text keeps every ref too
    for (const ref of ["@e6", "@e8", "@e9", "@e13", "@e15"]) expect(full.text).toContain(ref);
  });
});

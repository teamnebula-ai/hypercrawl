import { describe, it, expect } from "vitest";
import { parseRobots } from "./robots.js";

describe("parseRobots", () => {
  it("allows everything when there are no disallow rules", () => {
    const isAllowed = parseRobots("User-agent: *\nAllow: /");
    expect(isAllowed("/anything")).toBe(true);
  });
  it("blocks disallowed prefixes for the * group", () => {
    const isAllowed = parseRobots("User-agent: *\nDisallow: /admin\nDisallow: /private/");
    expect(isAllowed("/admin")).toBe(false);
    expect(isAllowed("/admin/users")).toBe(false);
    expect(isAllowed("/private/x")).toBe(false);
    expect(isAllowed("/public")).toBe(true);
  });
  it("Allow overrides Disallow by longest match", () => {
    const isAllowed = parseRobots("User-agent: *\nDisallow: /docs\nAllow: /docs/public");
    expect(isAllowed("/docs/secret")).toBe(false);
    expect(isAllowed("/docs/public/a")).toBe(true); // longer Allow wins
  });
  it("prefers a specific user-agent group over *", () => {
    const txt = "User-agent: *\nDisallow: /\n\nUser-agent: hypercrawl\nDisallow: /nope";
    const isAllowed = parseRobots(txt, "hypercrawl");
    expect(isAllowed("/ok")).toBe(true); // uses the hypercrawl group, not the * blanket ban
    expect(isAllowed("/nope")).toBe(false);
  });
  it("supports * and $ path wildcards", () => {
    const isAllowed = parseRobots("User-agent: *\nDisallow: /*.pdf$");
    expect(isAllowed("/files/report.pdf")).toBe(false);
    expect(isAllowed("/files/report.pdf?v=1")).toBe(true); // $ anchors the end
    expect(isAllowed("/page.html")).toBe(true);
  });
  it("treats an empty Disallow as allow-all for that group", () => {
    const isAllowed = parseRobots("User-agent: *\nDisallow:");
    expect(isAllowed("/anything")).toBe(true);
  });

  it("strips a very long comment without regex backtracking", () => {
    const isAllowed = parseRobots(
      `User-agent: *\nDisallow: /private #${"#".repeat(100_000)}`
    );
    expect(isAllowed("/private/data")).toBe(false);
  });
});

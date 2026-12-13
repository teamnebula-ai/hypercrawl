import { describe, it, expect } from "vitest";
import { parseRobots, robotsCrawlDelaySeconds } from "./robots.js";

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

describe("robotsCrawlDelaySeconds", () => {
  it("reads the delay from the group for our user agent over the * group", () => {
    const txt = [
      "User-agent: *",
      "Disallow: /tmp",
      "Crawl-delay: 20",
      "",
      "User-agent: hypercrawl",
      "Disallow:",
      "Crawl-delay: 1",
    ].join("\n");
    expect(robotsCrawlDelaySeconds(txt, "hypercrawl")).toBe(1);
    expect(robotsCrawlDelaySeconds(txt, "otherbot")).toBe(20);
  });

  it("falls back to the * group when no group names our agent", () => {
    expect(robotsCrawlDelaySeconds("User-agent: *\nCrawl-delay: 3\nDisallow:", "hypercrawl")).toBe(3);
  });

  it("does not borrow a * delay when our agent's group sets none, matching Disallow grouping", () => {
    const txt = "User-agent: *\nDisallow: /tmp\nCrawl-delay: 30\n\nUser-agent: hypercrawl\nDisallow: /private";
    expect(robotsCrawlDelaySeconds(txt, "hypercrawl")).toBeUndefined();
  });

  it("accepts fractional seconds", () => {
    expect(robotsCrawlDelaySeconds("User-agent: *\nCrawl-delay: 0.5", "hypercrawl")).toBe(0.5);
  });

  it("ignores values that are not non-negative numbers", () => {
    const txt = "User-agent: *\nCrawl-delay: soon\nCrawl-delay: -4\nCrawl-delay:";
    expect(robotsCrawlDelaySeconds(txt, "hypercrawl")).toBeUndefined();
  });

  it("returns undefined for a document with no groups", () => {
    expect(robotsCrawlDelaySeconds("<html>not robots</html>", "hypercrawl")).toBeUndefined();
    expect(robotsCrawlDelaySeconds("", "hypercrawl")).toBeUndefined();
  });

  it("leaves Allow/Disallow grouping unchanged when Crawl-delay sits between User-agent lines", () => {
    const txt = "User-agent: a\nCrawl-delay: 5\nUser-agent: hypercrawl\nDisallow: /x";
    expect(parseRobots(txt, "hypercrawl")("/x")).toBe(false);
    expect(robotsCrawlDelaySeconds(txt, "hypercrawl")).toBe(5);
  });
});

/**
 * Proves: a host offers itself before any parent, stops before a bare TLD, and
 * leaves IP literals and single labels alone.
 *
 * The case that motivated the file is `www.linkedin.com` finding a session
 * saved as `linkedin.com` — an exact-match lookup returned null there and the
 * crawl ran unauthenticated with no error, which reads as an expired login.
 */
import { describe, expect, it } from "vitest";
import { canonicalSessionDomain, normalizeHost, sessionDomainCandidates } from "./session-domains.js";

describe("normalizeHost", () => {
  it("lowercases, and drops a port and a trailing dot", () => {
    expect(normalizeHost("WWW.LinkedIn.com")).toBe("www.linkedin.com");
    expect(normalizeHost("linkedin.com:443")).toBe("linkedin.com");
    expect(normalizeHost("linkedin.com.")).toBe("linkedin.com");
    expect(normalizeHost("  linkedin.com  ")).toBe("linkedin.com");
  });

  it("returns empty for empty input", () => {
    expect(normalizeHost("")).toBe("");
  });
});

describe("canonicalSessionDomain", () => {
  it("strips www when another label remains", () => {
    expect(canonicalSessionDomain("WWW.Example.com")).toBe("example.com");
    expect(canonicalSessionDomain("www.linkedin.com:443")).toBe("linkedin.com");
  });

  it("does not strip www.com down to com", () => {
    expect(canonicalSessionDomain("www.com")).toBe("www.com");
  });
});

describe("sessionDomainCandidates", () => {
  it("offers the exact host before its parent", () => {
    expect(sessionDomainCandidates("www.linkedin.com")).toEqual([
      "www.linkedin.com",
      "linkedin.com",
    ]);
  });

  it("offers a www twin after apex so legacy www rows still resolve", () => {
    expect(sessionDomainCandidates("linkedin.com")).toEqual([
      "linkedin.com",
      "www.linkedin.com",
    ]);
  });

  it("keeps a deliberate subdomain session ahead of the apex one", () => {
    // m.facebook.com must win when both are stored; order is the whole
    // guarantee, since the caller takes the first hit.
    expect(sessionDomainCandidates("m.facebook.com")[0]).toBe("m.facebook.com");
  });

  it("walks every level of a deep host", () => {
    expect(sessionDomainCandidates("a.b.example.com")).toEqual([
      "a.b.example.com",
      "b.example.com",
      "example.com",
      "www.a.b.example.com",
    ]);
  });

  it("never offers a bare TLD", () => {
    expect(sessionDomainCandidates("linkedin.com")).toEqual([
      "linkedin.com",
      "www.linkedin.com",
    ]);
    expect(sessionDomainCandidates("a.b.example.com")).not.toContain("com");
  });

  it("leaves an IPv4 literal alone rather than walking its octets", () => {
    expect(sessionDomainCandidates("127.0.0.1")).toEqual(["127.0.0.1"]);
  });

  it("handles a single label and empty input", () => {
    expect(sessionDomainCandidates("localhost")).toEqual(["localhost"]);
    expect(sessionDomainCandidates("")).toEqual([]);
  });

  it("normalizes before walking", () => {
    expect(sessionDomainCandidates("WWW.LinkedIn.com:443")).toEqual([
      "www.linkedin.com",
      "linkedin.com",
    ]);
  });
});

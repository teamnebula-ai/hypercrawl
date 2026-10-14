/**
 * The Collector extension pushes a signed-in browser's cookies to the hosted
 * server. That body is untrusted input, so the parser decides what may be
 * stored: a real host, at least one cookie, and only cookies that belong to it.
 */

import { describe, it, expect } from "vitest";
import { parseSessionImport, MAX_IMPORT_COOKIES } from "./session-import.js";

const li = (over: Record<string, unknown> = {}) => ({
  name: "li_at",
  value: "tok",
  domain: ".linkedin.com",
  path: "/",
  httpOnly: true,
  secure: true,
  sameSite: "None",
  ...over,
});

describe("parseSessionImport", () => {
  it("accepts cookies for the domain, its subdomains and its parents", () => {
    const res = parseSessionImport({
      domain: "WWW.LinkedIn.com",
      cookies: [
        li(),
        li({ name: "bcookie", domain: "www.linkedin.com" }),
        li({ name: "lang", domain: ".m.www.linkedin.com" }),
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.domain).toBe("www.linkedin.com");
    expect(res.cookies.map((c) => c.name)).toEqual(["li_at", "bcookie", "lang"]);
  });

  it("rejects a cookie that belongs to another site, naming it", () => {
    const res = parseSessionImport({
      domain: "linkedin.com",
      cookies: [li(), li({ name: "SID", domain: ".google.com" })],
    });
    expect(res).toEqual({ ok: false, error: expect.stringContaining("SID (.google.com)") });
  });

  it("does not treat a lookalike suffix as a subdomain", () => {
    const res = parseSessionImport({ domain: "linkedin.com", cookies: [li({ domain: ".evillinkedin.com" })] });
    expect(res.ok).toBe(false);
  });

  it("refuses an empty cookie list instead of storing a login that is not there", () => {
    const res = parseSessionImport({ domain: "linkedin.com", cookies: [] });
    expect(res).toEqual({ ok: false, error: expect.stringContaining("sign in") });
  });

  it("refuses a missing or malformed domain", () => {
    expect(parseSessionImport({ cookies: [li()] }).ok).toBe(false);
    expect(parseSessionImport({ domain: "https://linkedin.com/in/x", cookies: [li()] }).ok).toBe(false);
    expect(parseSessionImport({ domain: "localhost", cookies: [li({ domain: "localhost" })] }).ok).toBe(false);
  });

  it("refuses cookies that do not match the cookie shape", () => {
    const res = parseSessionImport({ domain: "linkedin.com", cookies: [{ name: "li_at" }] });
    expect(res).toEqual({ ok: false, error: expect.stringContaining("cookies") });
  });

  it("caps the number of cookies one push may carry", () => {
    const many = Array.from({ length: MAX_IMPORT_COOKIES + 1 }, (_, i) => li({ name: `c${i}` }));
    expect(parseSessionImport({ domain: "linkedin.com", cookies: many }).ok).toBe(false);
  });

  it("refuses a signed-out X or Instagram save so it never displaces a saved login", () => {
    const x = parseSessionImport({
      domain: "x.com",
      cookies: [{ name: "guest_id", value: "g", domain: ".x.com", path: "/" }],
    });
    expect(x).toMatchObject({ ok: false });
    expect(!x.ok && x.error).toMatch(/signed out.*auth_token.*unchanged/);
    const ig = parseSessionImport({
      domain: "instagram.com",
      cookies: [{ name: "csrftoken", value: "t", domain: ".instagram.com", path: "/" }],
    });
    expect(!ig.ok && ig.error).toMatch(/sessionid/);
  });

  it("accepts a signed-in X save", () => {
    expect(parseSessionImport({
      domain: "x.com",
      cookies: [
        { name: "auth_token", value: "a", domain: ".x.com", path: "/" },
        { name: "twid", value: "u%3D1", domain: ".x.com", path: "/" },
      ],
    })).toMatchObject({ ok: true, domain: "x.com" });
  });
});

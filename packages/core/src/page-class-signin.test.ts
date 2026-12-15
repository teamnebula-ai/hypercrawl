/**
 * Phase 8 F2 fix: a sign-in-shaped page is an auth wall, also when the form has no password
 * field yet (identifier-first sign-in: email or phone first). Synthetic pages.
 */
import { describe, expect, it } from "vitest";
import { classifyPage } from "./page-class.js";

const FOOTER = "<footer><p>Help centre</p><p>Terms of use</p><p>Privacy policy</p><p>Download the app</p></footer>";
const page = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body>${body}${FOOTER}</body></html>`;

describe("identifier-first sign-in pages", () => {
  it("a sign-in / register heading over a one-field form is an auth wall", () => {
    const html = page("Shop | Account", `<main><h1>Sign in / Register</h1><form><input type="text" placeholder="Email or phone number"><button>Continue</button></form>
      <ul><li>All data is safeguarded</li><li>Free returns within 90 days</li><li>Price adjustment</li></ul></main>`);
    const c = classifyPage(html, 200, { rendered: true, url: "https://shop.test/" });
    expect(c.class).toBe("auth-wall");
    expect(c.reasons).toContain("signin-form");
  });

  it("an email-first log-in page is an auth wall", () => {
    const html = page("Log in", `<main><h1>Welcome back</h1><form><label>Email <input type="email" name="email"></label><button>Next</button></form></main>`);
    expect(classifyPage(html, 200, { url: "https://shop.test/orders" }).class).toBe("auth-wall");
  });

  it("the same page requested at a login URL stays content", () => {
    const html = page("Log in", `<main><h1>Log in</h1><form><input type="email" name="email"><button>Next</button></form></main>`);
    expect(classifyPage(html, 200, { url: "https://shop.test/login" }).class).not.toBe("auth-wall");
  });
});

describe("pages with forms that are not sign-in walls", () => {
  const PROSE = "The council approved the new ferry timetable on Tuesday after a long consultation with residents. ";
  const article = `<article>${Array.from({ length: 8 }, () => `<p>${PROSE.repeat(2)}</p>`).join("")}</article>`;

  it("an article with a sign-up newsletter form is content", () => {
    const html = page("Ferry timetable approved", `<main><h1>Ferry timetable approved</h1>${article}<h2>Sign up for our newsletter</h2><form><input type="email"></form></main>`);
    expect(classifyPage(html, 200).class).toBe("content");
  });

  it("a short search page is not an auth wall", () => {
    const html = page("Search", `<main><h1>Search the catalogue</h1><form role="search"><input type="text" name="q"><button>Search</button></form><p>Try a title, an author or a subject.</p></main>`);
    expect(classifyPage(html, 200).class).not.toBe("auth-wall");
  });

  it("a short page whose only form is a site search, under a sign-in link heading, is not an auth wall", () => {
    const html = page("Store locator", `<header><h2>Sign in</h2></header><main><h1>Find a store</h1><form action="/search"><input type="text" name="query"></form><p>Enter a city or postcode.</p></main>`);
    expect(classifyPage(html, 200).class).not.toBe("auth-wall");
  });

  it("a long store page with a header sign-in modal is content", () => {
    const html = page("Spring collection", `<div class="modal"><h2>Sign in</h2><form><input type="email"><input type="password"></form></div><main><h1>Spring collection</h1>${article}</main>`);
    expect(classifyPage(html, 200).class).toBe("content");
  });
});

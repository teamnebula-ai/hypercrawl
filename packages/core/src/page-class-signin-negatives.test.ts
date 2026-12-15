/**
 * Phase 8 W3 review fix: the identifier-first sign-in rule (F1) must not fire on ordinary short
 * pages that happen to carry a newsletter, footer, hidden or search form, or a log-in / sign-up
 * word in the title or h1. Synthetic pages; the first two are the reviewer's repros.
 */
import { describe, expect, it } from "vitest";
import { classifyPage } from "./page-class.js";

const PARA = "Most home routers ship with a web admin page. Open a browser on a device connected to the network and type the router address. ";

describe("short pages with a non-sign-in form are not auth walls", () => {
  it("a help article about logging in, with a footer newsletter form (reviewer repro)", () => {
    const html = `<!doctype html><html><head><title>How to log in to your router | Example Help</title></head><body>
<header><form action="/results"><input name="search_query" placeholder="Search help"></form></header>
<main><h1>How to log in to your router</h1><p>${PARA}</p><p>${PARA} The default user name and password are printed on a sticker under the device; change them after the first login.</p>
<ol><li>Find the address</li><li>Enter the credentials</li><li>Change the password</li></ol></main>
<footer><form action="/newsletter"><label>Get tips by email <input type="email" name="email"></label><button>Subscribe</button></form></footer></body></html>`;
    const c = classifyPage(html, 200, { url: "https://help.example.com/articles/router-login-guide" });
    expect(c.class).not.toBe("auth-wall");
    expect(classifyPage(html, 200, { rendered: true, url: "https://help.example.com/articles/router-login-guide" }).class).not.toBe("auth-wall");
  });

  it("a shop homepage titled 'Sign up and save' with a newsletter form (reviewer repro)", () => {
    const html = `<!doctype html><html><head><title>Sign up and save 10% — Acme Coffee</title></head><body><main><h1>Acme Coffee</h1><p>${PARA}</p><p>Single origin beans roasted weekly and shipped the same day. Prices from $14.</p></main><form action="/subscribe"><input type="email" name="email"><button>Join</button></form></body></html>`;
    expect(classifyPage(html, 200, { url: "https://acme.example/" }).class).not.toBe("auth-wall");
    expect(classifyPage(html, 200, { rendered: true, url: "https://acme.example/" }).class).not.toBe("auth-wall");
  });

  it("a short page whose h1 says sign up, over a one-field newsletter form", () => {
    const html = `<!doctype html><html><head><title>Newsletter</title></head><body><main><h1>Sign up for our newsletter</h1><p>One email a week with the best recipes.</p>
<form><input type="email" name="email" placeholder="you@example.com"><button>Sign up</button></form></main></body></html>`;
    expect(classifyPage(html, 200, { url: "https://cook.example/newsletter" }).class).not.toBe("auth-wall");
  });

  it("a newsletter form whose button reads Notify me, under a log-in h1", () => {
    const html = `<!doctype html><html><head><title>Coming soon</title></head><body><main><h1>Log in is coming soon</h1><p>We are rebuilding accounts.</p>
<form><input type="email" name="email"><button>Notify me</button></form></main></body></html>`;
    expect(classifyPage(html, 200, { url: "https://app.example/" }).class).not.toBe("auth-wall");
  });

  it("a hidden sign-in modal on a short page", () => {
    const html = `<!doctype html><html><head><title>Opening hours</title></head><body><main><h1>Sign in to the library</h1><p>Open Monday to Saturday, 9am to 6pm.</p></main>
<div class="modal" hidden><form><input type="email" name="email"><button>Continue</button></form></div></body></html>`;
    expect(classifyPage(html, 200, { url: "https://library.example/hours" }).class).not.toBe("auth-wall");
  });

  it("an aria-hidden sign-in modal on a short page", () => {
    const html = `<!doctype html><html><head><title>Opening hours</title></head><body><main><h1>Log in or visit us</h1><p>Open Monday to Saturday, 9am to 6pm.</p></main>
<div class="modal" aria-hidden="true"><form><input type="email" name="email"><button>Log in</button></form></div></body></html>`;
    expect(classifyPage(html, 200, { url: "https://library.example/hours" }).class).not.toBe("auth-wall");
  });

  it("a sign-in form inside a closed <dialog> on a short page", () => {
    const html = `<!doctype html><html><head><title>Store</title></head><body><main><h1>Log in for member prices</h1><p>Members save on every order.</p></main>
<dialog><form><input type="email" name="email"><button>Continue</button></form></dialog></body></html>`;
    expect(classifyPage(html, 200, { url: "https://store.example/" }).class).not.toBe("auth-wall");
  });

  it("a footer email form on a short page whose h1 mentions signing in", () => {
    const html = `<!doctype html><html><head><title>Help</title></head><body><main><h1>Trouble signing in? Sign in help</h1><p>Reset your password from the account page.</p></main>
<footer><form><input type="email" name="email"><button>Continue</button></form></footer></body></html>`;
    expect(classifyPage(html, 200, { url: "https://help.example/signing" }).class).not.toBe("auth-wall");
  });

  it("a site search whose field name is not one of the exact search names", () => {
    const html = `<!doctype html><html><head><title>Help</title></head><body><main><h1>Log in help</h1><p>Find answers about accounts.</p>
<form action="/find"><input type="text" name="search_term" placeholder="Search articles"><button>Go</button></form></main></body></html>`;
    expect(classifyPage(html, 200, { url: "https://help.example/" }).class).not.toBe("auth-wall");
  });

  it("a one-field form with no sign-in submit control under a log-in h1", () => {
    const html = `<!doctype html><html><head><title>Help</title></head><body><main><h1>Log in problems</h1><p>Tell us what went wrong.</p>
<form><input type="text" name="subject"><button>Send</button></form></main></body></html>`;
    expect(classifyPage(html, 200, { url: "https://help.example/contact" }).class).not.toBe("auth-wall");
  });
});

describe("a how-to heading about logging in is not a sign-in gate", () => {
  it("the router article with a header Sign in link is still content", () => {
    const html = `<!doctype html><html><head><title>How to log in to your router</title></head><body><header><a href="/account">Sign in</a></header>
<main><h1>How to log in to your router</h1><p>${PARA}</p><p>${PARA}</p></main></body></html>`;
    expect(classifyPage(html, 200, { url: "https://help.example.com/articles/router-login-guide" }).class).not.toBe("auth-wall");
  });

  it("a weak gate phrase with no sign-in control on the page is not a gate", () => {
    const html = `<!doctype html><html><head><title>Wifi</title></head><body><main><h1>Wifi at the library</h1><p>Log in with your card number on the network page; ask staff if it fails.</p></main></body></html>`;
    expect(classifyPage(html, 200, { url: "https://library.example/wifi" }).class).not.toBe("auth-wall");
  });

  it("a weak gate phrase beside a Sign in button is still a gate", () => {
    const html = `<!doctype html><html><head><title>Boards</title></head><body><main><h1>Sign in with your work account</h1><button>Sign in</button></main></body></html>`;
    expect(classifyPage(html, 200, { url: "https://app.example/boards/7" }).class).toBe("auth-wall");
  });
});

describe("identifier-first sign-in pages stay auth walls", () => {
  const FOOTER = "<footer><p>Help centre</p><p>Terms of use</p></footer>";

  it("temu-style: sign in / register h1 over a one-field form with Continue", () => {
    const html = `<!doctype html><html><head><title>Shop | Account</title></head><body><main><h1>Sign in / Register</h1><form><input type="text" placeholder="Email or phone number"><button>Continue</button></form>
<ul><li>All data is safeguarded</li><li>Free returns within 90 days</li></ul></main>${FOOTER}</body></html>`;
    for (const rendered of [true, false]) {
      const c = classifyPage(html, 200, { rendered, url: "https://shop.test/" });
      expect(c.class).toBe("auth-wall");
      expect(c.reasons).toContain("signin-form");
    }
  });

  it("an email-first page whose submit is an input[type=submit] reading Next", () => {
    const html = `<!doctype html><html><head><title>Account</title></head><body><main><h1>Sign in</h1><form><input type="email" name="identifier"><input type="submit" value="Next"></form></main>${FOOTER}</body></html>`;
    expect(classifyPage(html, 200, { url: "https://shop.test/orders" }).class).toBe("auth-wall");
  });

  it("a log-in h1 over a form with a password field", () => {
    const html = `<!doctype html><html><head><title>Account</title></head><body><main><h1>Log in</h1><form><input type="text" name="user"><input type="password" name="pw"><button>Go</button></form></main>${FOOTER}</body></html>`;
    expect(classifyPage(html, 200, { url: "https://shop.test/orders" }).class).toBe("auth-wall");
  });
});

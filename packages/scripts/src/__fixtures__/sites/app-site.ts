/**
 * A signed-in web app for the login check: /home shows the account menu when the
 * session is signed in, and redirects to a sign-in wall when it is not. The
 * fixture never accepts a password; signing in is a test switch (`loggedIn`).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { chrome, page, send, type FixtureSite, type Receipt, type SiteVariant } from "./server.js";

export class AppSite implements FixtureSite {
  name = "app";
  variant: SiteVariant = "v1";
  receipts: Receipt[] = [];
  loggedIn = true;
  /** Serve the sign-in wall at /home itself instead of redirecting (some sites do). */
  wallInPlace = false;

  homeHtml(): string {
    if (this.variant === "major") {
      return page("Home", chrome("major", `<div class="who"><span class="who-pic"></span><span class="who-name">me</span></div>`, "App"));
    }
    const minor = this.variant === "minor";
    const main = `<main role="main" class="${minor ? "dash" : "home"}"><div class="${minor ? "dash-side" : "sidenav"}"><nav aria-label="Account">` +
      `<button type="button" id="${minor ? "acct-menu" : "account-switcher"}" class="${minor ? "acct-v2" : "acct"}" aria-label="Account menu"><span class="handle">@fixture_user</span></button></nav></div>` +
      `<section class="${minor ? "dash-feed" : "feed"}" aria-label="Home timeline"><article role="article"><p>Hello</p></article><article role="article"><p>World</p></article></section></main>`;
    return page("Home", chrome(this.variant, main, "App"));
  }

  wallHtml(): string {
    return page("Sign in", `<main role="main" class="auth"><h1>Sign in</h1><form class="auth-form" action="/login" method="post"><label for="u">Email or username</label><input id="u" name="u">` +
      `<label for="p">Password</label><input id="p" name="p" type="password"><button type="submit">Sign in</button></form><p><a href="/signup">Create account</a></p></main>`);
  }

  handle(_req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (url.pathname === "/home") {
      if (this.loggedIn) return send(res, 200, this.homeHtml());
      if (this.wallInPlace) return send(res, 200, this.wallHtml());
      res.writeHead(302, { location: "/login?next=%2Fhome" });
      return void res.end();
    }
    if (url.pathname === "/login") return send(res, 200, this.wallHtml());
    send(res, 404, page("Not found", "<p>not found</p>"));
  }
}

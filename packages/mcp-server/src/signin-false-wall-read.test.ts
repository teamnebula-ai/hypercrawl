/**
 * Phase 8 W3 review fix: the read classifier must not refuse ordinary short pages as
 * AUTH_WALL (the reviewer's two repros). Synthetic pages.
 */
import { describe, expect, it } from "vitest";
import { classifyCrawlBody } from "./site-tools.js";

const PARA = "Most home routers ship with a web admin page. Open a browser on a device connected to the network and type the router address. ";

const ARTICLE = `<!doctype html><html><head><title>How to log in to your router | Example Help</title></head><body>
<header><form action="/results"><input name="search_query" placeholder="Search help"></form></header>
<main><h1>How to log in to your router</h1><p>${PARA}</p><p>${PARA} The default user name and password are printed on a sticker under the device; change them after the first login.</p>
<ol><li>Find the address</li><li>Enter the credentials</li><li>Change the password</li></ol></main>
<footer><form action="/newsletter"><label>Get tips by email <input type="email" name="email"></label><button>Subscribe</button></form></footer></body></html>`;

const SHOP = `<!doctype html><html><head><title>Sign up and save 10% — Acme Coffee</title></head><body><main><h1>Acme Coffee</h1><p>${PARA}</p><p>Single origin beans roasted weekly and shipped the same day. Prices from $14.</p></main><form action="/subscribe"><input type="email" name="email"><button>Join</button></form></body></html>`;

describe("classifyCrawlBody on short pages with newsletter forms", () => {
  it("serves the router help article", () => {
    for (const rendered of [true, false]) {
      expect(classifyCrawlBody(ARTICLE, { url: "https://help.example.com/articles/router-login-guide", status: 200, rendered })).toBeUndefined();
    }
  });

  it("serves the coffee shop homepage", () => {
    for (const rendered of [true, false]) {
      expect(classifyCrawlBody(SHOP, { url: "https://acme.example/", status: 200, rendered })).toBeUndefined();
    }
  });
});

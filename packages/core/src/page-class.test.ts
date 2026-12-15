import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classifyPage, looksSoft404 } from "./page-class.js";
import { assessBlock, looksBlocked } from "./escalate.js";
import { documentToHtml } from "./documents/html.js";
import * as core from "./index.js";

// Hand-written synthetic pages. None is copied from a real site.
const BUNDLES = Array.from({ length: 4 }, (_, i) => `<script src="/static/js/chunk-${i}.9f3a1c.js" defer></script>`).join("");

const reactShell = `<!doctype html><html><head><meta charset="utf-8"><title>Notes</title>
<meta property="og:title" content="Notes"><link rel="canonical" href="https://notes.example/"></head>
<body><div id="root"></div>${BUNDLES}</body></html>`;

const nextShellLoading = `<!doctype html><html><head><title>Studio</title></head>
<body><div id="__next"><div class="spinner">Loading...</div></div>
<script id="__NEXT_DATA__" type="application/json">{"props":{},"page":"/"}</script>${BUNDLES}</body></html>`;

const noscriptShell = `<!doctype html><html><head><title>Board</title></head>
<body><noscript>You need to enable JavaScript to run this app.</noscript><div id="app"></div>
<script type="module" src="/assets/index-a1b2c3.js"></script></body></html>`;

const longProse = Array.from({ length: 12 }, (_, i) =>
  `<p>Paragraph ${i} explains how the sample widget handles retries, backoff and timeouts in considerable detail for readers.</p>`).join("");

const article = `<!doctype html><html><head><title>Widget retries</title></head><body>
<header><nav><a href="/">Home</a> <a href="/docs">Docs</a> <a href="/login">Sign in</a></nav></header>
<main><article><h1>Widget retries</h1>${longProse}</article></main><footer>Example Corp</footer></body></html>`;

const loginPage = `<!doctype html><html><head><title>Sign in to Acme</title></head><body>
<main><h1>Sign in to your account</h1>
<form action="/session" method="post"><label>Email <input type="email" name="email"></label>
<label>Password <input type="password" name="password"></label><button type="submit">Sign in</button></form>
<a href="/forgot">Forgot password?</a></main></body></html>`;

const gateNoPassword = `<!doctype html><html><head><title>Q3 report - Acme</title></head><body>
<main><h1>Please sign in to view this report</h1><p>This content is available to members only.</p>
<a class="btn" href="/auth/start">Sign in</a></main></body></html>`;

const cloudflareStub = `<html><head><title>Just a moment...</title></head><body><div id="cf-chl-widget"></div>
<p>Checking your browser before accessing the site.</p></body></html>`;

describe("classifyPage: content", () => {
  it("classifies a server-rendered article as content", () => {
    const r = classifyPage(article, 200);
    expect(r.class).toBe("content");
    expect(r.reasons.length).toBeGreaterThan(0);
  });

  it("an article with a Sign in link in its nav is content, not an auth wall", () => {
    expect(classifyPage(article, 200).class).toBe("content");
  });

  it("docs with a login form embedded in a sidebar are content when the page has real prose", () => {
    const html = `<html><head><title>API docs</title></head><body><aside><form><input type="password" name="p"></form></aside>
<main><h1>API docs</h1>${longProse}</main></body></html>`;
    expect(classifyPage(html, 200).class).toBe("content");
  });

  it("a SPA that hydrated real text is content after render", () => {
    const html = `<html><body><div id="root"><main><h1>Dashboard</h1>${longProse}</main></div>${BUNDLES}</body></html>`;
    expect(classifyPage(html, 200, { rendered: true }).class).toBe("content");
    expect(classifyPage(html, 200).class).toBe("content");
  });

  it("an extracted document envelope is content, whatever words it contains", () => {
    const html = documentToHtml(
      { kind: "docx", title: "Access denied policy", markdown: "# Access denied policy\n\nSign in to continue.", text: "x" } as never,
      [{ type: "paragraph", text: "Access denied. Sign in to continue." }] as never,
    );
    expect(classifyPage(html, 200).class).toBe("content");
  });
});

describe("classifyPage: bot-block agrees with looksBlocked", () => {
  it("a challenge page is bot-block", () => {
    expect(classifyPage(cloudflareStub, 200).class).toBe("bot-block");
  });

  it("a 403 / 429 wall is bot-block whatever the body", () => {
    expect(classifyPage(article, 403).class).toBe("bot-block");
    expect(classifyPage(article, 429).class).toBe("bot-block");
  });

  it("bot-block reasons are the assessBlock reasons", () => {
    const r = classifyPage(cloudflareStub, 200);
    expect(r.reasons).toEqual(assessBlock(cloudflareStub, 200).reasons);
  });

  it("every blocked and ok fixture agrees with looksBlocked (bot-block iff looksBlocked on a non-shell signal)", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "__fixtures__", "blocks");
    for (const kind of ["blocked", "ok"] as const) {
      for (const f of readdirSync(join(root, kind))) {
        const html = readFileSync(join(root, kind, f), "utf8");
        const a = assessBlock(html, 200);
        const botReasons = a.reasons.filter((r) => !r.startsWith("shell:"));
        const cls = classifyPage(html, 200).class;
        if (botReasons.length > 0) expect(cls, `${kind}/${f}`).toBe("bot-block");
        else expect(cls, `${kind}/${f}`).not.toBe("bot-block");
        if (cls === "bot-block") expect(looksBlocked(html, 200), `${kind}/${f}`).toBe(true);
      }
    }
  });
});

describe("classifyPage: app-shell", () => {
  // React streams a Suspense boundary as a hidden segment plus an inline script that moves it into place.
  const streamed = (segment: string) => `<!doctype html><html><head><title>Lab</title></head><body>
<div hidden=""></div><!--$?--><template id="B:0"></template><div class="spinner">Loading...</div><!--/$-->${BUNDLES}
<div hidden id="S:0">${segment}</div><script>$RC("B:0","S:0")</script></body></html>`;

  it("server-rendered text in a streamed React segment is content, not an app shell", () => {
    expect(classifyPage(streamed(`<main><h1>About the lab</h1>${longProse}</main>`), 200).class).toBe("content");
  });

  it("a streamed segment that holds only a placeholder is still an app shell", () => {
    expect(classifyPage(streamed("<p>Loading...</p>"), 200).class).toBe("app-shell");
  });

  it("text in an ordinary hidden element does not make a shell into content", () => {
    const menu = `<body><div id="root"></div><div hidden id="menu">${longProse}</div>${BUNDLES}</body>`;
    expect(classifyPage(menu, 200).class).toBe("app-shell");
  });

  it("a short paragraph notice with one script is content", () => {
    const notice = `<!doctype html><html><head><title>Notice</title></head><body><p>This domain is reserved for
use in documentation and is not available for registration or transfer.</p><script src="/s.js"></script></body></html>`;
    expect(classifyPage(notice, 200).class).toBe("content");
  });

  it("an empty React mount root with bundles is an app shell", () => {
    const r = classifyPage(reactShell, 200);
    expect(r.class).toBe("app-shell");
    expect(r.reasons.some((x) => x.startsWith("mount-root"))).toBe(true);
  });

  it("a Next shell showing only Loading... is an app shell", () => {
    expect(classifyPage(nextShellLoading, 200).class).toBe("app-shell");
  });

  it("a noscript enable-JavaScript shell is an app shell", () => {
    expect(classifyPage(noscriptShell, 200).class).toBe("app-shell");
  });

  it("an app shell carrying publisher metadata is still an app shell, not bot-block", () => {
    expect(looksBlocked(reactShell, 200)).toBe(false);
    expect(classifyPage(reactShell, 200).class).toBe("app-shell");
  });

  it("an app shell that looksBlocked only through a shell heuristic is app-shell, not bot-block", () => {
    const bare = `<html><head></head><body><div id="app"></div><script src="/a.js"></script><script src="/b.js"></script></body></html>`;
    expect(looksBlocked(bare, 200)).toBe(true);
    expect(classifyPage(bare, 200).class).toBe("app-shell");
  });

  it("after a render that still has no content it stays an app shell", () => {
    const r = classifyPage(reactShell, 200, { rendered: true });
    expect(r.class).toBe("app-shell");
    expect(r.reasons).toContain("rendered");
  });

  it("a page with no text and no app evidence is empty, not an app shell", () => {
    expect(classifyPage("<html><head><title>x</title></head><body></body></html>", 200).class).toBe("empty");
    expect(classifyPage("<html><body><div></div></body></html>", 200, { rendered: true }).class).toBe("empty");
  });
});

describe("classifyPage: auth-wall", () => {
  it("a login page reached through a content URL is an auth wall", () => {
    const r = classifyPage(loginPage, 200, { url: "https://acme.example/reports/q3" });
    expect(r.class).toBe("auth-wall");
  });

  it("a sign-in gate without a password field is an auth wall", () => {
    expect(classifyPage(gateNoPassword, 200, { url: "https://acme.example/reports/q3" }).class).toBe("auth-wall");
  });

  it("the same login page requested at a login URL is content (it is what was asked for)", () => {
    expect(classifyPage(loginPage, 200, { url: "https://acme.example/login" }).class).toBe("content");
    expect(classifyPage(loginPage, 200, { url: "https://acme.example/users/sign_in?next=/" }).class).toBe("content");
  });

  it("a 401 login page is an auth wall", () => {
    expect(classifyPage(loginPage, 401, { url: "https://acme.example/x" }).class).toBe("auth-wall");
  });

  it("without a url a login page still classifies as auth-wall", () => {
    expect(classifyPage(loginPage, 200).class).toBe("auth-wall");
  });

  it("a login form rendered into a SPA root counts after render", () => {
    const html = `<html><body><div id="root"><h1>Log in</h1><form><input type="email"><input type="password"><button>Log in</button></form></div>${BUNDLES}</body></html>`;
    expect(classifyPage(html, 200, { rendered: true, url: "https://app.example/boards/7" }).class).toBe("auth-wall");
  });

  it("a challenge page that mentions logging in is still bot-block", () => {
    const html = `<html><head><title>Just a moment...</title></head><body><div id="cf-chl-widget"></div><p>Checking your browser. Log in to continue.</p><input type="password"></body></html>`;
    expect(classifyPage(html, 200).class).toBe("bot-block");
  });
});

describe("classifyPage: soft-404 and empty", () => {
  it("a 404 status with a not-found body is soft-404", () => {
    const html = `<html><head><title>Page not found</title></head><body><h1>Page not found</h1><p>The page you want is gone.</p></body></html>`;
    expect(classifyPage(html, 404).class).toBe("soft-404");
    expect(classifyPage(html, 200).class).toBe("soft-404");
  });

  it("looksSoft404 reads the title shape", () => {
    expect(looksSoft404("<title>404: page not found | acme</title>")).toBe(true);
    expect(looksSoft404("<title>lost &amp; found | acme</title>")).toBe(false);
  });

  it("looksSoft404 reads a not-found h1 on a page whose title is only the site name", () => {
    const shell = (h1: string): string =>
      `<html><head><title>Acme US</title></head><body><nav><a href="/">Shop</a></nav>` +
      `<main><p>Oops!</p><h1 class="title" id="not-found-title">${h1}</h1><p>The page you want is hiding. Try again.</p></main></body></html>`;
    for (const h of ["Page not found", "Page Not Found.", "404", "404 - Page not found", "Error 404", "Oops! Page not found", "Sorry, this page could not be found", "This page doesn't exist", "Not found"]) {
      expect(looksSoft404(shell(h).toLowerCase()), h).toBe(true);
    }
    expect(classifyPage(shell("Page not found"), 200).class).toBe("soft-404");
  });

  it("looksSoft404 ignores h1s that only mention not-found words", () => {
    const shell = (h1: string, rest = ""): string =>
      `<html><head><title>Acme</title></head><body><main><h1>${h1}</h1>${rest}<p>Body text.</p></main></body></html>`;
    for (const h of ["Lost and Found", "Page Not Found: a short history of the 404", "Found: the missing page of the novel", "404 Club Membership", "Not Found Records - New Releases", "Model 4040 page"]) {
      expect(looksSoft404(shell(h).toLowerCase()), h).toBe(false);
    }
    // Only the page's first h1 counts: a later h1 in a help widget is not the page.
    expect(looksSoft404(shell("Acme Widget Pro", "<aside><h1>Page not found?</h1></aside>").toLowerCase())).toBe(false);
  });

  it("a 404 status whose body is a rich article is still content (custom error page with real prose)", () => {
    expect(classifyPage(article, 404).class).toBe("content");
  });
});

describe("classifyPage: export", () => {
  it("is exported from the core index (for fetch-first acceptance checks)", () => {
    expect(typeof core.classifyPage).toBe("function");
    expect(typeof core.looksSoft404).toBe("function");
  });
});

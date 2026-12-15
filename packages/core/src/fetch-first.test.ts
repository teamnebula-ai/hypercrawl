import { describe, it, expect, vi } from "vitest";
import {
  FETCH_FIRST_MIN_TEXT_CHARS,
  fetchFirst,
  fetchFirstEnabled,
  judgeFetched,
  type FetchedDoc,
} from "./fetch-first.js";

const PARA =
  "The committee met on Tuesday to review the proposal, and after a long discussion about budgets, " +
  "schedules and staffing it agreed to publish the revised plan for public comment next month. ";
const article = (n = 8): string =>
  `<!doctype html><html><head><title>Plan published</title></head><body><nav><a href="/">Home</a></nav>` +
  `<main><article><h1>Plan published</h1>${Array.from({ length: n }, (_, i) => `<p>${PARA}Item ${i}.</p>`).join("")}` +
  `</article></main><footer>Copyright</footer></body></html>`;

const doc = (html: string, extra: Partial<FetchedDoc> = {}): FetchedDoc => ({
  html,
  status: 200,
  contentType: "text/html; charset=utf-8",
  ...extra,
});

describe("judgeFetched", () => {
  it("accepts a readable article and returns the render path's markdown", () => {
    const v = judgeFetched(doc(article()));
    expect(v.accepted).toBe(true);
    if (v.accepted) {
      expect(v.markdown).toContain("# Plan published");
      expect(v.markdown).toContain("revised plan for public comment");
    }
  });

  it("rejects an error status even when the body looks fine", () => {
    const v = judgeFetched(doc(article(), { status: 404 }));
    expect(v).toMatchObject({ accepted: false, reason: "status" });
    expect(judgeFetched(doc(article(), { status: 500 }))).toMatchObject({ accepted: false, reason: "status" });
  });

  it("rejects a non-HTML content type, accepts xhtml and a missing type that starts like HTML", () => {
    expect(judgeFetched(doc(article(), { contentType: "application/json" }))).toMatchObject({ accepted: false, reason: "content-type" });
    expect(judgeFetched(doc(article(), { contentType: "application/pdf" }))).toMatchObject({ accepted: false, reason: "content-type" });
    expect(judgeFetched(doc(article(), { contentType: "application/xhtml+xml" })).accepted).toBe(true);
    expect(judgeFetched({ html: article(), status: 200 }).accepted).toBe(true);
  });

  it("rejects a page looksBlocked flags (challenge page)", () => {
    const challenge =
      `<html><head><title>Just a moment...</title></head><body><div id="cf-chl-widget">Checking your browser before accessing</div>` +
      `<p>Verify you are human by completing the action below. ${PARA.repeat(4)}</p></body></html>`;
    expect(judgeFetched(doc(challenge))).toMatchObject({ accepted: false, reason: "blocked" });
  });

  it("rejects an empty SPA app shell", () => {
    const shell =
      `<!doctype html><html><head><title>Acme</title><meta property="og:title" content="Acme"></head><body>` +
      `<div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript>` +
      `<script src="/static/js/main.js"></script></body></html>`;
    expect(judgeFetched(doc(shell))).toMatchObject({ accepted: false, reason: "app-shell" });
  });

  it("does not call a server-rendered page with a framework mount point an app shell", () => {
    const ssr = article().replace("<main>", `<main><div id="__next">`).replace("</main>", `</div></main>`) +
      `<script src="/_next/static/a.js"></script>`;
    expect(judgeFetched(doc(ssr)).accepted).toBe(true);
  });

  it("rejects too little main text, and accepts exactly the threshold", () => {
    const short = judgeFetched(doc("<html><body><main><h1>Hi</h1><p>Short page.</p></main></body></html>"));
    expect(short.accepted).toBe(false);
    const body = "x".repeat(FETCH_FIRST_MIN_TEXT_CHARS);
    const exact = judgeFetched(doc(`<html><body><main><p>${body}</p></main></body></html>`));
    expect(exact.accepted).toBe(true);
    const below = judgeFetched(doc(`<html><body><main><p>${body.slice(1)}</p></main></body></html>`));
    expect(below).toMatchObject({ accepted: false, reason: "thin" });
  });

  it("honours a custom minTextChars", () => {
    const html = `<html><body><main><h1>Notes</h1><p>${"y".repeat(60)}</p></main></body></html>`;
    expect(judgeFetched(doc(html), { minTextChars: 50 }).accepted).toBe(true);
    expect(judgeFetched(doc(html), { minTextChars: 500 }).accepted).toBe(false);
  });

  it("rejects every page class but content, using the shared classifyPage (workstream S4)", () => {
    const login =
      `<!doctype html><html><head><title>Sign in</title></head><body><h1>Sign in to continue</h1>` +
      `<form><input type="email"><input type="password"><button>Sign in</button></form></body></html>`;
    expect(judgeFetched(doc(login))).toMatchObject({ accepted: false, reason: "auth-wall" });
    const gone = article().replace("<title>Plan published</title>", "<title>404: Page Not Found | Acme</title>").replace(/<p>[\s\S]*<\/article>/, "<p>Sorry.</p></article>");
    expect(judgeFetched(doc(gone))).toMatchObject({ accepted: false, reason: "soft-404" });
  });

  it("lets an injected classifier replace classifyPage", () => {
    const classify = vi.fn(() => ({ class: "auth-wall" as const, reasons: ["test"] }));
    expect(judgeFetched(doc(article()), { classify })).toMatchObject({ accepted: false, reason: "auth-wall" });
    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify.mock.calls[0]).toEqual([expect.any(String), 200, { rendered: false }]);
    expect(judgeFetched(doc(article()), { classify: () => ({ class: "content", reasons: [] }) }).accepted).toBe(true);
  });

  it("rejects a page with a video player so the render path keeps its transcript/frames", () => {
    const html = article().replace("</article>", `<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe></article>`);
    expect(judgeFetched(doc(html))).toMatchObject({ accepted: false, reason: "video" });
  }, 10_000);
});

describe("fetchFirst", () => {
  it("serves from the fetch when the page is accepted", async () => {
    const fetch = vi.fn(async () => doc(article()));
    const r = await fetchFirst("https://example.com/a", { fetch });
    expect(fetch).toHaveBeenCalledWith("https://example.com/a");
    expect(r).toMatchObject({ via: "fetch" });
    if (r.via === "fetch") {
      expect(r.html).toContain("<article>");
      expect(r.markdown).toContain("Plan published");
    }
  });

  it("falls back to render with the reason when the page is rejected", async () => {
    const r = await fetchFirst("https://example.com/a", { fetch: async () => doc(article(), { status: 403 }) });
    expect(r).toEqual({ via: "render", reason: "status" });
  });

  it("falls back to render when the fetch throws, never throwing itself", async () => {
    const r = await fetchFirst("https://example.com/a", {
      fetch: async () => {
        throw new Error("fetch failed");
      },
    });
    expect(r).toMatchObject({ via: "render", reason: "fetch-error" });
  });

  it("goes straight to render, without fetching, when disabled", async () => {
    const fetch = vi.fn(async () => doc(article()));
    const r = await fetchFirst("https://example.com/a", { fetch }, { enabled: false });
    expect(fetch).not.toHaveBeenCalled();
    expect(r).toEqual({ via: "render", reason: "disabled" });
  });

  it("lets the caller veto an otherwise accepted page", async () => {
    const r = await fetchFirst(
      "https://example.com/a",
      { fetch: async () => doc(article()) },
      { reject: () => "soft-404" },
    );
    expect(r).toEqual({ via: "render", reason: "caller:soft-404" });
  });

  it("hands the caller's veto the HTTP status with the body", async () => {
    const reject = vi.fn((_html: string, _status?: number) => null);
    await fetchFirst("https://example.com/a", { fetch: async () => doc(article(), { status: 203 }) }, { reject });
    expect(reject).toHaveBeenCalledWith(expect.stringContaining("<article>"), 203);
  });
});

describe("fetchFirstEnabled", () => {
  it("is on by default and off for the usual false words", () => {
    expect(fetchFirstEnabled({})).toBe(true);
    expect(fetchFirstEnabled({ HYPERCRAWL_FETCH_FIRST: "1" })).toBe(true);
    for (const off of ["0", "false", "off", "no", "OFF"]) expect(fetchFirstEnabled({ HYPERCRAWL_FETCH_FIRST: off })).toBe(false);
  });
});

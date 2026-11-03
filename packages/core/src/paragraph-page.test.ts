import { describe, expect, it, vi } from "vitest";
import { looksBlocked, fetchWithEscalation } from "./escalate.js";
import { waitForChallengeResolved } from "./browser.js";

// example.com switched from a heading to this paragraph-only document.
const notice = "This domain is for use in documentation examples without needing permission. " +
  "This is not a service; avoid relying on it for testing and monitoring purposes.";
const document = `<html><head><title>Example Domain</title></head><body><p>${notice}</p><script src="/s.js"></script></body></html>`;

describe("small paragraph-only documents", () => {
  it("accepts readable paragraph content without requiring a heading", () => {
    expect(looksBlocked(document)).toBe(false);
  });

  it("returns without polling a challenge or escalating to another proxy", async () => {
    const page = { content: vi.fn(async () => document), waitForTimeout: vi.fn(async () => {}) };
    expect(await waitForChallengeResolved(page)).toEqual({ solved: true, html: document });
    expect(page.waitForTimeout).not.toHaveBeenCalled();
    const fetchHtml = vi.fn(async () => document);
    expect(await fetchWithEscalation("https://fixture.test/notice", {
      fetchHtml, residentialProxy: "http://proxy.test:8080",
    })).toMatchObject({ blocked: false, escalated: false, via: "direct" });
    expect(fetchHtml).toHaveBeenCalledOnce();
  });

  it.each([403, 429, 503])("keeps HTTP %i blocked despite readable content", (status) => {
    expect(looksBlocked(document, status)).toBe(true);
  });

  it.each(["checking your browser", "access denied", "/cdn-cgi/challenge-platform/h/"])(
    "keeps the explicit challenge marker %s blocked", (marker) => {
      expect(looksBlocked(document.replace(notice, `${notice} ${marker}`))).toBe(true);
    },
  );

  it.each([
    "<p></p>", "<p>Please wait.</p>", `<p><script>${notice}</script></p>`,
    `<p><style>${notice}</style></p>`, `<template><p>${notice}</p></template>`,
    `<p hidden>${notice}</p>`, `<div aria-hidden="true"><p>${notice}</p></div>`,
  ])("keeps empty, short, and non-visible paragraph stubs blocked: %s", (body) => {
    expect(looksBlocked(`<html><body>${body}</body></html>`)).toBe(true);
  });
});

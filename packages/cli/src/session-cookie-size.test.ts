import { describe, it, expect } from "vitest";
import type { Cookie } from "@hypercrawl/bridge";
import {
  MAX_COOKIE_BYTES,
  cookieByteLength,
  cookiesToStorageState,
  splitOversizedCookies,
} from "./session.js";

function cookie(name: string, value: string): Cookie {
  return {
    name,
    value,
    domain: ".example.com",
    path: "/",
    expires: -1,
    httpOnly: false,
    secure: true,
    sameSite: "Lax",
  } as Cookie;
}

describe("cookieByteLength", () => {
  it("measures name + value in bytes, not UTF-16 units", () => {
    // "é" is two bytes in UTF-8 but one JS string unit; measuring in units
    // would under-count and let an over-limit cookie through.
    expect(cookieByteLength(cookie("a", "é"))).toBe(3);
  });

  it("treats a missing value as empty rather than throwing", () => {
    expect(cookieByteLength({ name: "a", value: undefined as unknown as string })).toBe(1);
  });
});

describe("splitOversizedCookies", () => {
  it("keeps a cookie exactly at the limit and drops the one past it", () => {
    const atLimit = cookie("k", "v".repeat(MAX_COOKIE_BYTES - 1));
    const overLimit = cookie("k", "v".repeat(MAX_COOKIE_BYTES));
    const { kept, dropped } = splitOversizedCookies([atLimit, overLimit]);
    expect(kept).toHaveLength(1);
    expect(cookieByteLength(kept[0]!)).toBe(MAX_COOKIE_BYTES);
    expect(dropped).toEqual(["k"]);
  });

  it("reports every dropped name so the operator can see what is missing", () => {
    const big = "x".repeat(MAX_COOKIE_BYTES);
    const { kept, dropped } = splitOversizedCookies([
      cookie("session", "small"),
      cookie("__cf_ob", big),
      cookie("blob", big),
    ]);
    expect(kept.map((c) => c.name)).toEqual(["session"]);
    expect(dropped).toEqual(["__cf_ob", "blob"]);
  });
});

describe("cookiesToStorageState", () => {
  it("excludes oversized cookies, because CDP rejects the whole batch over one", () => {
    // This is the regression: a single Cloudflare challenge blob used to make
    // Storage.setCookies fail with "Invalid cookie fields", losing the session.
    const state = cookiesToStorageState([
      cookie("auth", "keepme"),
      cookie("__cf_ob", "x".repeat(MAX_COOKIE_BYTES + 1)),
    ]);
    expect(state.cookies).toHaveLength(1);
    expect((state.cookies[0] as { name: string }).name).toBe("auth");
  });

  it("does not persist drop metadata into the stored state", () => {
    // The state is written to the session store verbatim; extra keys would be
    // saved forever and handed to Playwright on every later crawl.
    const state = cookiesToStorageState([cookie("auth", "v")]);
    expect(Object.keys(state).sort()).toEqual(["cookies", "origins"]);
  });
});

import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Cookie } from "@hypercrawl/bridge";
import { cookiesToStorageState, authSave, authList, loadLocalSession } from "./session.js";

const dir = mkdtempSync(join(tmpdir(), "hc-session-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("cookiesToStorageState", () => {
  it("maps a fully-specified cookie", () => {
    const cookies: Cookie[] = [
      {
        name: "sid",
        value: "abc",
        domain: ".example.com",
        path: "/",
        expires: 1700000000,
        httpOnly: true,
        secure: true,
        sameSite: "Strict",
      },
    ];
    const state = cookiesToStorageState(cookies);
    expect(state.origins).toEqual([]);
    expect(state.cookies).toHaveLength(1);
    expect(state.cookies[0]!).toEqual({
      name: "sid",
      value: "abc",
      domain: ".example.com",
      path: "/",
      expires: 1700000000,
      httpOnly: true,
      secure: true,
      sameSite: "Strict",
    });
  });

  it("defaults missing expires to -1 (session cookie)", () => {
    const state = cookiesToStorageState([
      { name: "n", value: "v", domain: "x.com", path: "/" },
    ]);
    expect(state.cookies[0]!.expires).toBe(-1);
  });

  it("maps sameSite 'unspecified' to 'Lax'", () => {
    const state = cookiesToStorageState([
      { name: "n", value: "v", domain: "x.com", path: "/", sameSite: "unspecified" },
    ]);
    expect(state.cookies[0]!.sameSite).toBe("Lax");
  });

  it("maps undefined sameSite to 'Lax'", () => {
    const state = cookiesToStorageState([
      { name: "n", value: "v", domain: "x.com", path: "/" },
    ]);
    expect(state.cookies[0]!.sameSite).toBe("Lax");
  });

  it("preserves Lax/Strict/None", () => {
    const state = cookiesToStorageState([
      { name: "a", value: "1", domain: "x.com", path: "/", sameSite: "Lax" },
      { name: "b", value: "2", domain: "x.com", path: "/", sameSite: "None" },
    ]);
    expect(state.cookies[0]!.sameSite).toBe("Lax");
    expect(state.cookies[1]!.sameSite).toBe("None");
  });

  it("coerces httpOnly/secure to booleans", () => {
    const state = cookiesToStorageState([
      { name: "n", value: "v", domain: "x.com", path: "/" },
    ]);
    expect(state.cookies[0]!.httpOnly).toBe(false);
    expect(state.cookies[0]!.secure).toBe(false);
    expect(typeof state.cookies[0]!.httpOnly).toBe("boolean");
    expect(typeof state.cookies[0]!.secure).toBe("boolean");
  });
});

describe("authSave", () => {
  it("captures cookies via injected pullCookies and writes <dataDir>/sessions/<domain>.json", async () => {
    const dataDir = join(dir, "save1");
    const pullCookies = async (domain: string): Promise<Cookie[]> => {
      expect(domain).toBe("linkedin.com");
      return [
        { name: "li_at", value: "tok", domain: ".linkedin.com", path: "/", httpOnly: true, secure: true },
        { name: "JSESSIONID", value: "j", domain: ".linkedin.com", path: "/" },
      ];
    };
    const result = await authSave({ HYPERCRAWL_DATA_DIR: dataDir }, "linkedin.com", { pullCookies });
    expect(result.domain).toBe("linkedin.com");
    expect(result.cookieCount).toBe(2);
    expect(result.path).toBe(join(dataDir, "sessions", "linkedin.com.json"));

    const written = JSON.parse(readFileSync(result.path, "utf8"));
    expect(written.origins).toEqual([]);
    expect(written.cookies).toHaveLength(2);
    expect(written.cookies[0]!.expires).toBe(-1);
    expect(written.cookies[0]!.sameSite).toBe("Lax");
  });
});

describe("authList", () => {
  it("returns an empty array when sessions dir is missing", () => {
    const out = authList({ HYPERCRAWL_DATA_DIR: join(dir, "missing") });
    expect(out).toEqual([]);
  });

  it("lists saved sessions with cookieCount and savedAt", () => {
    const dataDir = join(dir, "list1");
    const sessionsDir = join(dataDir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const state = { cookies: [{ name: "a", value: "1", domain: "x.com", path: "/" }, { name: "b", value: "2", domain: "x.com", path: "/" }], origins: [] };
    writeFileSync(join(sessionsDir, "x.com.json"), JSON.stringify(state));
    const when = new Date("2026-01-02T03:04:05Z");
    utimesSync(join(sessionsDir, "x.com.json"), when, when);

    const out = authList({ HYPERCRAWL_DATA_DIR: dataDir });
    expect(out).toHaveLength(1);
    expect(out[0]!.domain).toBe("x.com");
    expect(out[0]!.cookieCount).toBe(2);
    expect(out[0]!.savedAt).toBe(when.toISOString());
  });
});

describe("loadLocalSession", () => {
  it("returns null when no session file exists for the domain", () => {
    const out = loadLocalSession({ HYPERCRAWL_DATA_DIR: join(dir, "ls-missing") }, "example.com");
    expect(out).toBeNull();
  });

  it("reads back a session written by authSave", async () => {
    const dataDir = join(dir, "ls-read");
    await authSave({ HYPERCRAWL_DATA_DIR: dataDir }, "example.com", {
      pullCookies: async () => [
        { name: "sid", value: "abc", domain: ".example.com", path: "/", httpOnly: true, secure: true },
      ],
    });
    const out = loadLocalSession({ HYPERCRAWL_DATA_DIR: dataDir }, "example.com");
    expect(out).not.toBeNull();
    expect(out!.origins).toEqual([]);
    expect(out!.cookies).toHaveLength(1);
    expect(out!.cookies[0]!.name).toBe("sid");
  });
});

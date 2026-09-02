import { describe, it, expect, vi } from "vitest";
import { resolveAuthedSession } from "./session-resolve.js";
import { SessionUnavailableError } from "./secrets.js";
import type { StorageState } from "@hypercrawl/registry";

const STATE: StorageState = { cookies: [{ name: "li_at", value: "x" }], origins: [] };
const OTHER: StorageState = { cookies: [{ name: "sm", value: "y" }], origins: [] };

const silent = () => {};

describe("resolveAuthedSession", () => {
  it("DB-first: returns the DB session and never touches Secret Manager", async () => {
    const getSession = vi.fn(async () => STATE);
    const loadSecretSession = vi.fn(async () => OTHER);
    const r = await resolveAuthedSession({
      domain: "linkedin.com",
      tenantId: "acme",
      hasDb: true,
      gcpProject: "proj",
      getSession,
      loadSecretSession,
      onError: silent,
    });
    expect(r).toEqual({ storageState: STATE, source: "db" });
    expect(getSession).toHaveBeenCalledWith("acme", "linkedin.com");
    expect(loadSecretSession).not.toHaveBeenCalled();
  });

  it("falls through to Secret Manager on a DB miss", async () => {
    const r = await resolveAuthedSession({
      domain: "linkedin.com",
      tenantId: "local",
      hasDb: true,
      gcpProject: "proj",
      getSession: async () => null,
      loadSecretSession: async () => OTHER,
      onError: silent,
    });
    expect(r).toEqual({ storageState: OTHER, source: "secret" });
  });

  it("returns none when the DB misses AND the secret is genuinely absent", async () => {
    const r = await resolveAuthedSession({
      domain: "x.com",
      tenantId: "local",
      hasDb: true,
      gcpProject: "proj",
      getSession: async () => null,
      loadSecretSession: async () => {
        throw new SessionUnavailableError("x.com");
      },
      onError: silent,
    });
    expect(r).toEqual({ source: "none" });
  });

  it("a DB error is loud-but-non-fatal and falls through to Secret Manager", async () => {
    const onError = vi.fn();
    const r = await resolveAuthedSession({
      domain: "linkedin.com",
      tenantId: "local",
      hasDb: true,
      gcpProject: "proj",
      getSession: async () => {
        throw new Error("connection refused");
      },
      loadSecretSession: async () => OTHER,
      onError,
    });
    expect(r).toEqual({ storageState: OTHER, source: "secret" });
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]![0]).toContain("DB session lookup failed");
  });

  it("a real Secret Manager misconfig (not NOT_FOUND) fails loud", async () => {
    await expect(
      resolveAuthedSession({
        domain: "linkedin.com",
        tenantId: "local",
        hasDb: true,
        gcpProject: "proj",
        getSession: async () => null,
        loadSecretSession: async () => {
          throw new Error("PERMISSION_DENIED");
        },
        onError: silent,
      }),
    ).rejects.toThrow("PERMISSION_DENIED");
  });

  it("no DB and no GCP project: no lookups, unauthed", async () => {
    const getSession = vi.fn(async () => STATE);
    const loadSecretSession = vi.fn(async () => OTHER);
    const r = await resolveAuthedSession({
      domain: "example.com",
      tenantId: "local",
      hasDb: false,
      getSession,
      loadSecretSession,
      onError: silent,
    });
    expect(r).toEqual({ source: "none" });
    expect(getSession).not.toHaveBeenCalled();
    expect(loadSecretSession).not.toHaveBeenCalled();
  });

  it("skips the DB lookup when no DB is configured, still tries Secret Manager", async () => {
    const getSession = vi.fn(async () => STATE);
    const r = await resolveAuthedSession({
      domain: "linkedin.com",
      tenantId: "local",
      hasDb: false,
      gcpProject: "proj",
      getSession,
      loadSecretSession: async () => OTHER,
      onError: silent,
    });
    expect(r).toEqual({ storageState: OTHER, source: "secret" });
    expect(getSession).not.toHaveBeenCalled();
  });
});

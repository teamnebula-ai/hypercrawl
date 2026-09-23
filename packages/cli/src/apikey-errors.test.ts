import { describe, expect, it } from "vitest";
import { describeApiKeyCreateFailure } from "./apikey-errors.js";
import { formatCliFailure } from "./errors.js";

/** Shape drizzle produces: the pg error is on `.cause`, never on the throw itself. */
function drizzleWrapped(constraint: string): Error {
  const driver = Object.assign(new Error("insert or update violates foreign key constraint"), {
    code: "23503",
    constraint,
  });
  return Object.assign(new Error("Failed query: insert into ... params: hunter2"), {
    cause: driver,
  });
}

const target = { tenantId: "local", userId: "shawn" };

describe("describeApiKeyCreateFailure", () => {
  it("names the missing user for a user_id foreign key violation", () => {
    const mapped = describeApiKeyCreateFailure(
      drizzleWrapped("api_keys_user_id_users_id_fk"),
      target,
    );
    const output = formatCliFailure(mapped, {});
    expect(output).toContain("no user 'shawn' exists");
    expect(output).toContain("api_keys.user_id");
    expect(output).not.toContain("command failed");
  });

  it("names the missing tenant for a tenant_id foreign key violation", () => {
    const mapped = describeApiKeyCreateFailure(
      drizzleWrapped("api_keys_tenant_id_tenants_id_fk"),
      target,
    );
    expect(formatCliFailure(mapped, {})).toContain("no tenant 'local' exists");
  });

  it("never leaks the driver payload into the operator message", () => {
    const mapped = describeApiKeyCreateFailure(
      drizzleWrapped("api_keys_user_id_users_id_fk"),
      target,
    );
    expect(formatCliFailure(mapped, {})).not.toContain("hunter2");
  });

  it("still maps when the driver omits the constraint name", () => {
    const driver = Object.assign(new Error("fk violation"), { code: "23503" });
    const mapped = describeApiKeyCreateFailure(Object.assign(new Error("wrapped"), { cause: driver }), target);
    expect(formatCliFailure(mapped, {})).toContain("foreign key");
  });

  it("hands back unrelated errors untouched so they stay redacted", () => {
    const original = new Error("connection terminated: password=hunter2");
    const mapped = describeApiKeyCreateFailure(original, target);
    expect(mapped).toBe(original);
    expect(formatCliFailure(mapped, {})).not.toContain("hunter2");
  });

  it("does not recurse forever on a circular cause chain", () => {
    const looped: { cause?: unknown } = {};
    looped.cause = looped;
    expect(() => describeApiKeyCreateFailure(looped, target)).not.toThrow();
  });
});

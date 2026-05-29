import { describe, it, expect } from "vitest";
import type { StorageState } from "./session.js";
import { pushSession, loadSession, type SecretClient } from "./secrets.js";

const sampleState: StorageState = {
  cookies: [{ name: "li_at", value: "tok", domain: ".linkedin.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }],
  origins: [],
};

interface Call {
  method: string;
  arg: unknown;
}

function fakeClient(opts: {
  createBehavior?: "ok" | "already-exists";
  accessPayload?: string | null; // null => NOT_FOUND
} = {}): { client: SecretClient; calls: Call[] } {
  const calls: Call[] = [];
  const client: SecretClient = {
    async createSecret(req) {
      calls.push({ method: "createSecret", arg: req });
      if (opts.createBehavior === "already-exists") {
        const err = new Error("already exists") as Error & { code?: number };
        err.code = 6; // ALREADY_EXISTS
        throw err;
      }
      return { name: req.parent + "/secrets/" + req.secretId };
    },
    async addSecretVersion(req) {
      calls.push({ method: "addSecretVersion", arg: req });
      return { name: req.parent + "/versions/3" };
    },
    async accessSecretVersion(req) {
      calls.push({ method: "accessSecretVersion", arg: req });
      if (opts.accessPayload === null || opts.accessPayload === undefined) {
        const err = new Error("not found") as Error & { code?: number };
        err.code = 5; // NOT_FOUND
        throw err;
      }
      return { payload: { data: Buffer.from(opts.accessPayload, "utf8") } };
    },
  };
  return { client, calls };
}

describe("pushSession", () => {
  it("throws a clear error when HYPERCRAWL_GCP_PROJECT is unset", async () => {
    const { client } = fakeClient();
    await expect(
      pushSession({}, "linkedin.com", { client, readFile: async () => JSON.stringify(sampleState) }),
    ).rejects.toThrow(/HYPERCRAWL_GCP_PROJECT/);
  });

  it("creates the secret then adds a version with the file payload", async () => {
    const { client, calls } = fakeClient({ createBehavior: "ok" });
    const result = await pushSession(
      { HYPERCRAWL_GCP_PROJECT: "hypercrawl-neb" },
      "linkedin.com",
      { client, readFile: async () => JSON.stringify(sampleState) },
    );
    expect(result.domain).toBe("linkedin.com");
    expect(result.secretId).toBe("session__linkedin_com");
    expect(result.version).toBe("3");

    const create = calls.find((c) => c.method === "createSecret")!;
    expect((create.arg as any).parent).toBe("projects/hypercrawl-neb");
    expect((create.arg as any).secretId).toBe("session__linkedin_com");

    const add = calls.find((c) => c.method === "addSecretVersion")!;
    expect((add.arg as any).parent).toBe("projects/hypercrawl-neb/secrets/session__linkedin_com");
    expect((add.arg as any).payload.data.toString("utf8")).toBe(JSON.stringify(sampleState));
  });

  it("ignores ALREADY_EXISTS on createSecret and still adds a version", async () => {
    const { client, calls } = fakeClient({ createBehavior: "already-exists" });
    const result = await pushSession(
      { HYPERCRAWL_GCP_PROJECT: "hypercrawl-neb" },
      "x.com",
      { client, readFile: async () => JSON.stringify(sampleState) },
    );
    expect(result.secretId).toBe("session__x_com");
    expect(calls.some((c) => c.method === "addSecretVersion")).toBe(true);
  });

  it("sanitizes the domain into the secretId", async () => {
    const { client } = fakeClient({ createBehavior: "ok" });
    const result = await pushSession(
      { HYPERCRAWL_GCP_PROJECT: "p" },
      "sub.example.co.uk/path",
      { client, readFile: async () => JSON.stringify(sampleState) },
    );
    expect(result.secretId).toBe("session__sub_example_co_uk_path");
  });
});

describe("loadSession", () => {
  it("accesses the latest version and parses the StorageState", async () => {
    const { client, calls } = fakeClient({ accessPayload: JSON.stringify(sampleState) });
    const state = await loadSession({ HYPERCRAWL_GCP_PROJECT: "hypercrawl-neb" }, "linkedin.com", { client });
    expect(state).toEqual(sampleState);
    const access = calls.find((c) => c.method === "accessSecretVersion")!;
    expect((access.arg as any).name).toBe("projects/hypercrawl-neb/secrets/session__linkedin_com/versions/latest");
  });

  it("throws secret_unavailable on NOT_FOUND", async () => {
    const { client } = fakeClient({ accessPayload: null });
    await expect(
      loadSession({ HYPERCRAWL_GCP_PROJECT: "p" }, "linkedin.com", { client }),
    ).rejects.toThrow("secret_unavailable: session/linkedin.com");
  });

  it("throws a clear error when HYPERCRAWL_GCP_PROJECT is unset", async () => {
    const { client } = fakeClient({ accessPayload: JSON.stringify(sampleState) });
    await expect(loadSession({}, "linkedin.com", { client })).rejects.toThrow(/HYPERCRAWL_GCP_PROJECT/);
  });
});

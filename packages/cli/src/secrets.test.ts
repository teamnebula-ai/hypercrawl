import { describe, it, expect } from "vitest";
import type { StorageState } from "./session.js";
import { pushSession, loadSession, SessionUnavailableError, type SecretClient } from "./secrets.js";

const sampleState: StorageState = {
  cookies: [{ name: "session", value: "tok", domain: ".example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }],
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
      pushSession({}, "example.com", { client, loadSession: async () => sampleState }),
    ).rejects.toThrow(/HYPERCRAWL_GCP_PROJECT/);
  });

  it("creates the secret then adds a version from the encrypted store", async () => {
    const { client, calls } = fakeClient({ createBehavior: "ok" });
    const result = await pushSession(
      { HYPERCRAWL_GCP_PROJECT: "example-project" },
      "example.com",
      { client, loadSession: async () => sampleState },
    );
    expect(result.domain).toBe("example.com");
    expect(result.secretId).toBe("session__example_com");
    expect(result.version).toBe("3");

    const create = calls.find((c) => c.method === "createSecret")!;
    expect((create.arg as any).parent).toBe("projects/example-project");
    expect((create.arg as any).secretId).toBe("session__example_com");

    const add = calls.find((c) => c.method === "addSecretVersion")!;
    expect((add.arg as any).parent).toBe("projects/example-project/secrets/session__example_com");
    expect((add.arg as any).payload.data.toString("utf8")).toBe(JSON.stringify(sampleState));
  });

  it("ignores ALREADY_EXISTS on createSecret and still adds a version", async () => {
    const { client, calls } = fakeClient({ createBehavior: "already-exists" });
    const result = await pushSession(
      { HYPERCRAWL_GCP_PROJECT: "example-project" },
      "x.com",
      { client, loadSession: async () => sampleState },
    );
    expect(result.secretId).toBe("session__x_com");
    expect(calls.some((c) => c.method === "addSecretVersion")).toBe(true);
  });

  it("rejects non-hostname domains instead of colliding on underscores", async () => {
    const { client } = fakeClient({ createBehavior: "ok" });
    await expect(
      pushSession(
        { HYPERCRAWL_GCP_PROJECT: "p" },
        "sub.example.co.uk/path",
        { client, loadSession: async () => sampleState },
      ),
    ).rejects.toThrow(/invalid session domain/);
    await expect(
      pushSession(
        { HYPERCRAWL_GCP_PROJECT: "p" },
        "sub_example_com",
        { client, loadSession: async () => sampleState },
      ),
    ).rejects.toThrow(/invalid session domain/);
  });

  it("canonicalizes www when pushing so SM ids match apex crawls", async () => {
    const { client } = fakeClient({ createBehavior: "ok" });
    const result = await pushSession(
      { HYPERCRAWL_GCP_PROJECT: "p" },
      "www.example.com",
      { client, loadSession: async () => sampleState },
    );
    expect(result.domain).toBe("example.com");
    expect(result.secretId).toBe("session__example_com");
  });

  // `auth save` writes the encrypted store; this reader was left on the old
  // plaintext file when persistence moved, so the documented save-then-push
  // two-step failed with ENOENT on a path nothing writes any more.
  it("reads the encrypted store rather than the legacy file", async () => {
    const { client, calls } = fakeClient({ createBehavior: "ok" });
    let fileRead = false;
    await pushSession(
      { HYPERCRAWL_GCP_PROJECT: "p", HYPERCRAWL_TENANT_ID: "acme" },
      "example.com",
      {
        client,
        loadSession: async (tenant, domain) => {
          expect(tenant).toBe("acme");
          expect(domain).toBe("example.com");
          return sampleState;
        },
        readFile: async () => { fileRead = true; return "{}"; },
      },
    );
    expect(fileRead).toBe(false);
    const add = calls.find((c) => c.method === "addSecretVersion")!;
    expect(JSON.parse(String((add.arg as any).payload.data))).toEqual(sampleState);
  });

  it("falls back to the legacy file when the store has nothing", async () => {
    const { client, calls } = fakeClient({ createBehavior: "ok" });
    await pushSession(
      { HYPERCRAWL_GCP_PROJECT: "p" },
      "example.com",
      { client, loadSession: async () => null, readFile: async () => JSON.stringify(sampleState) },
    );
    const add = calls.find((c) => c.method === "addSecretVersion")!;
    expect(JSON.parse(String((add.arg as any).payload.data))).toEqual(sampleState);
  });

  it("names the fix when neither source has a session", async () => {
    const { client } = fakeClient({ createBehavior: "ok" });
    const attempt = pushSession({ HYPERCRAWL_GCP_PROJECT: "p" }, "example.com", {
        client,
        loadSession: async () => null,
        readFile: async () => { throw new Error("ENOENT"); },
      });

    await expect(attempt).rejects.toThrow(/auth save example\.com/);
    await expect(attempt).rejects.toBeInstanceOf(SessionUnavailableError);
  });

  it("defaults the tenant to local", async () => {
    const { client } = fakeClient({ createBehavior: "ok" });
    let seen = "";
    await pushSession({ HYPERCRAWL_GCP_PROJECT: "p" }, "example.com", {
      client,
      loadSession: async (t) => { seen = t; return sampleState; },
    });
    expect(seen).toBe("local");
  });

});

describe("loadSession", () => {
  it("accesses the latest version and parses the StorageState", async () => {
    const { client, calls } = fakeClient({ accessPayload: JSON.stringify(sampleState) });
    const state = await loadSession({ HYPERCRAWL_GCP_PROJECT: "example-project" }, "example.com", { client });
    expect(state).toEqual(sampleState);
    const access = calls.find((c) => c.method === "accessSecretVersion")!;
    expect((access.arg as any).name).toBe("projects/example-project/secrets/session__example_com/versions/latest");
  });

  it("throws secret_unavailable on NOT_FOUND", async () => {
    const { client } = fakeClient({ accessPayload: null });
    await expect(
      loadSession({ HYPERCRAWL_GCP_PROJECT: "p" }, "example.com", { client }),
    ).rejects.toThrow("secret_unavailable: session__example_com");
  });

  it("throws a clear error when HYPERCRAWL_GCP_PROJECT is unset", async () => {
    const { client } = fakeClient({ accessPayload: JSON.stringify(sampleState) });
    await expect(loadSession({}, "example.com", { client })).rejects.toThrow(/HYPERCRAWL_GCP_PROJECT/);
  });

  // A session pushed for the apex domain (`example.com`) must still serve a
  // crawl resolved as `www.example.com` on this fallback path — mirrors the
  // DB store's exact-host-then-parent walk so both sources agree.
  it("falls back from the exact host to a parent domain's secret", async () => {
    const calls: string[] = [];
    const client: SecretClient = {
      async createSecret() {
        throw new Error("not used");
      },
      async addSecretVersion() {
        throw new Error("not used");
      },
      async accessSecretVersion(req) {
        calls.push(req.name);
        if (req.name.includes("session__example_com")) {
          return { payload: { data: Buffer.from(JSON.stringify(sampleState), "utf8") } };
        }
        const err = new Error("not found") as Error & { code?: number };
        err.code = 5; // NOT_FOUND
        throw err;
      },
    };
    const state = await loadSession(
      { HYPERCRAWL_GCP_PROJECT: "example-project" },
      "www.example.com",
      { client },
    );
    expect(state).toEqual(sampleState);
    expect(calls).toEqual([
      "projects/example-project/secrets/session__www_example_com/versions/latest",
      "projects/example-project/secrets/session__example_com/versions/latest",
    ]);
  });

  it("throws secret_unavailable when neither the exact host nor any parent has a secret", async () => {
    const { client } = fakeClient({ accessPayload: null });
    await expect(
      loadSession({ HYPERCRAWL_GCP_PROJECT: "p" }, "www.example.com", { client }),
    ).rejects.toThrow("secret_unavailable: session__www_example_com");
  });
});

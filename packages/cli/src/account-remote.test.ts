import { describe, it, expect, vi } from "vitest";
import { remoteAccountStore } from "./account.js";

const state = (names: string[]) => ({ cookies: names.map((name) => ({ name, value: "v", domain: ".x.com", path: "/" })), origins: [] });

describe("remoteAccountStore", () => {
  it("posts a logged-in session to the server's /v1/accounts with the API key", async () => {
    const post = vi.fn(async () => new Response("{}", { status: 200 }));
    const store = remoteAccountStore("https://hc.example", "hc_key", post as unknown as typeof fetch);
    await store.put({ tenantId: "local", platform: "x", label: "reader-1", storageState: state(["auth_token", "ct0"]) });
    const [url, init] = post.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe("https://hc.example/v1/accounts");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer hc_key");
    expect(JSON.parse(init.body as string)).toMatchObject({ platform: "x", label: "reader-1" });
  });

  it("refuses a browser profile that is not logged in, before sending anything", async () => {
    const post = vi.fn();
    const store = remoteAccountStore("https://hc.example", "hc_key", post as unknown as typeof fetch);
    await expect(store.put({ tenantId: "local", platform: "x", label: "a", storageState: state(["guest_id"]) }))
      .rejects.toThrow(/no auth_token cookie/);
    expect(post).not.toHaveBeenCalled();
  });

  it("needs a key and https, and reports a server refusal", async () => {
    expect(() => remoteAccountStore("https://hc.example", undefined)).toThrow(/HYPERCRAWL_API_KEY/);
    expect(() => remoteAccountStore("http://hc.example", "k")).toThrow(/https/);
    const store = remoteAccountStore("https://hc.example", "k", (async () => new Response("nope", { status: 403 })) as unknown as typeof fetch);
    await expect(store.put({ tenantId: "local", platform: "x", label: "a", storageState: state(["auth_token"]) })).rejects.toThrow(/HTTP 403/);
  });
});

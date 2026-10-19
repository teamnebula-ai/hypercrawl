import { describe, it, expect, vi } from "vitest";
import { pushSessionRemote } from "./session.js";

const cookies = [
  { name: "sessionid", value: "s", domain: ".instagram.com", path: "/" },
  { name: "csrftoken", value: "c", domain: ".instagram.com", path: "/" },
];

describe("pushSessionRemote", () => {
  it("posts the cookies to the server's /v1/sessions with the API key and returns what it saved", async () => {
    const post = vi.fn(async () =>
      new Response(JSON.stringify({ saved: { domain: "instagram.com", cookieCount: 2, droppedOversized: [] } }), { status: 200 }),
    );
    const result = await pushSessionRemote("https://hc.example", "hc_key", "instagram.com", cookies as never, post as unknown as typeof fetch);
    const [url, init] = post.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe("https://hc.example/v1/sessions");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer hc_key");
    expect(JSON.parse(init.body as string)).toEqual({ domain: "instagram.com", cookies });
    expect(result).toEqual({ domain: "instagram.com", cookieCount: 2, droppedOversized: [] });
  });

  it("needs a key and https, refuses an empty capture, and reports a server refusal", async () => {
    const post = vi.fn();
    await expect(pushSessionRemote("https://hc.example", undefined, "x.com", cookies as never, post as never)).rejects.toThrow(/HYPERCRAWL_API_KEY/);
    await expect(pushSessionRemote("http://hc.example", "k", "x.com", cookies as never, post as never)).rejects.toThrow(/https/);
    await expect(pushSessionRemote("https://hc.example", "k", "x.com", [], post as never)).rejects.toThrow(/no cookies/);
    expect(post).not.toHaveBeenCalled();
    const refuse = (async () => new Response("nope", { status: 403 })) as unknown as typeof fetch;
    await expect(pushSessionRemote("https://hc.example", "k", "x.com", cookies as never, refuse)).rejects.toThrow(/HTTP 403/);
  });
});

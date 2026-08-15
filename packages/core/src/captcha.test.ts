import { describe, it, expect, vi } from "vitest";
import {
  detectCaptcha,
  createCapSolver,
  solverFromEnv,
  solveCaptchaOnPage,
  type SolvablePage,
} from "./captcha.js";

describe("detectCaptcha", () => {
  it("detects reCAPTCHA v2 + sitekey", () => {
    const html = `<form><div class="g-recaptcha" data-sitekey="6Lc_v2KEY_aaa"></div></form><script src="https://www.google.com/recaptcha/api.js"></script>`;
    expect(detectCaptcha(html)).toEqual({ type: "recaptcha-v2", sitekey: "6Lc_v2KEY_aaa" });
  });

  it("detects reCAPTCHA v3 via the render= param", () => {
    const html = `<script src="https://www.google.com/recaptcha/api.js?render=6Lc_v3KEY_bbb"></script>`;
    expect(detectCaptcha(html)).toEqual({ type: "recaptcha-v3", sitekey: "6Lc_v3KEY_bbb" });
  });

  it("detects reCAPTCHA v3 when render= is not the first query param", () => {
    const html = `<script src="https://www.google.com/recaptcha/api.js?hl=en&render=6Lc_v3KEY_ccc"></script>`;
    expect(detectCaptcha(html)).toEqual({ type: "recaptcha-v3", sitekey: "6Lc_v3KEY_ccc" });
  });

  it("handles a very long reCAPTCHA query structurally", () => {
    const html = `<script src="https://www.google.com/recaptcha/api.js?noise=${"!".repeat(
      100_000
    )}&render=bounded-key"></script>`;
    expect(detectCaptcha(html)).toEqual({
      type: "recaptcha-v3",
      sitekey: "bounded-key",
    });
  });

  it("treats render=explicit as v2 (the explicit-render sentinel, NOT a v3 sitekey)", () => {
    // reCAPTCHA v2 explicit rendering loads api.js?render=explicit; the value is a
    // sentinel, not a site key. The real key lives on the g-recaptcha widget.
    const html = `<form><div class="g-recaptcha" data-sitekey="6Lc_real_v2_key"></div></form><script src="https://www.google.com/recaptcha/api.js?render=explicit&onload=cb"></script>`;
    expect(detectCaptcha(html)).toEqual({ type: "recaptcha-v2", sitekey: "6Lc_real_v2_key" });
  });

  it("treats render=onload as v2 (also a sentinel, not a v3 sitekey)", () => {
    const html = `<script src="https://www.google.com/recaptcha/api.js?onload=cb&render=onload"></script>`;
    // No g-recaptcha widget in the static HTML, but it is still reCAPTCHA v2, not v3.
    expect(detectCaptcha(html)).toEqual({ type: "recaptcha-v2" });
  });

  it("detects hCaptcha + sitekey", () => {
    const html = `<div class="h-captcha" data-sitekey="hc-KEY-ccc"></div><script src="https://js.hcaptcha.com/1/api.js"></script>`;
    expect(detectCaptcha(html)).toEqual({ type: "hcaptcha", sitekey: "hc-KEY-ccc" });
  });

  it("detects Cloudflare Turnstile + sitekey", () => {
    const html = `<div class="cf-turnstile" data-sitekey="0x4AAA_ddd"></div><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>`;
    expect(detectCaptcha(html)).toEqual({ type: "turnstile", sitekey: "0x4AAA_ddd" });
  });

  it("returns null on a normal page", () => {
    expect(detectCaptcha(`<html><body><h1>Hello</h1></body></html>`)).toBeNull();
  });

  it("prefers a present hCaptcha widget over an incidental Turnstile script reference", () => {
    // A Cloudflare-fronted page can still reference challenges.cloudflare.com/turnstile
    // (an edge-injected managed-challenge script our stack resolves in-browser) while the
    // origin form actually presents hCaptcha. The real widget — carrying the data-sitekey
    // we must solve — is the authoritative signal; the script-src mention must not shadow it.
    const html = `<!-- edge: challenges.cloudflare.com/turnstile/v0/api.js --><form><div class="h-captcha" data-sitekey="hc-REAL-KEY"></div></form>`;
    expect(detectCaptcha(html)).toEqual({ type: "hcaptcha", sitekey: "hc-REAL-KEY" });
  });

  it("prefers a present reCAPTCHA v2 widget over an incidental hCaptcha script reference", () => {
    const html = `<script src="https://js.hcaptcha.com/1/api.js"></script><form><div class="g-recaptcha" data-sitekey="6Lc_real_v2"></div></form>`;
    expect(detectCaptcha(html)).toEqual({ type: "recaptcha-v2", sitekey: "6Lc_real_v2" });
  });

  it("still falls back to the Turnstile script src when no widget class is present", () => {
    // No recognizable widget element — the script-src is the only signal, so it stands.
    const html = `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>`;
    expect(detectCaptcha(html)).toEqual({ type: "turnstile" });
  });

  it("requires an exact HTTPS hCaptcha script hostname", () => {
    expect(
      detectCaptcha(`<script src="https://js.hcaptcha.com.evil.example/1/api.js"></script>`)
    ).toBeNull();
    expect(
      detectCaptcha(`<script src="https://js.hcaptcha.com@evil.example/1/api.js"></script>`)
    ).toBeNull();
    expect(
      detectCaptcha(`<script src="http://js.hcaptcha.com/1/api.js"></script>`)
    ).toBeNull();
    expect(
      detectCaptcha(`<script src="//js.hcaptcha.com/1/api.js"></script>`)
    ).toEqual({ type: "hcaptcha" });
  });
});

describe("createCapSolver", () => {
  const okFetch = (responses: unknown[]) => {
    let i = 0;
    return vi.fn(async () => ({ json: async () => responses[Math.min(i++, responses.length - 1)] }) as Response);
  };

  it("creates a task then polls until ready and returns the token", async () => {
    const fetchImpl = okFetch([
      { errorId: 0, taskId: "t1" },
      { status: "processing" },
      { status: "ready", solution: { gRecaptchaResponse: "TOKEN-XYZ" } },
    ]);
    const solver = createCapSolver({ apiKey: "k", fetchImpl: fetchImpl as unknown as typeof fetch, pollIntervalMs: 1, sleep: async () => {} });
    const token = await solver.solve({ type: "recaptcha-v2", sitekey: "sk", url: "https://x.com" });
    expect(token).toBe("TOKEN-XYZ");
    // first call createTask, then getTaskResult(s)
    expect((fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain("/createTask");
    expect((fetchImpl as ReturnType<typeof vi.fn>).mock.calls[1]![0]).toContain("/getTaskResult");
  });

  it("returns the turnstile token field", async () => {
    const fetchImpl = okFetch([
      { errorId: 0, taskId: "t2" },
      { status: "ready", solution: { token: "CF-TOKEN" } },
    ]);
    const solver = createCapSolver({ apiKey: "k", fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} });
    expect(await solver.solve({ type: "turnstile", sitekey: "sk", url: "https://x.com" })).toBe("CF-TOKEN");
  });

  it("throws on a CapSolver error response", async () => {
    const fetchImpl = okFetch([{ errorId: 1, errordescription: "ERROR_KEY_DENIED" }]);
    const solver = createCapSolver({ apiKey: "bad", fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} });
    await expect(solver.solve({ type: "hcaptcha", sitekey: "sk", url: "https://x.com" })).rejects.toThrow(/ERROR_KEY_DENIED/);
  });
});

describe("solverFromEnv", () => {
  it("returns a solver when HYPERCRAWL_CAPTCHA_API_KEY is set", () => {
    expect(solverFromEnv({ HYPERCRAWL_CAPTCHA_API_KEY: "k" })).not.toBeNull();
  });
  it("returns null when no key is set (dormant)", () => {
    expect(solverFromEnv({})).toBeNull();
  });
});

describe("solveCaptchaOnPage", () => {
  function fakePage(html: string): SolvablePage & { evals: string[] } {
    const evals: string[] = [];
    return {
      evals,
      content: async () => html,
      url: () => "https://target.test/login",
      evaluate: (async (expr: string) => {
        evals.push(expr);
      }) as SolvablePage["evaluate"],
    };
  }

  it("detects, solves, and injects the token", async () => {
    const page = fakePage(`<div class="h-captcha" data-sitekey="hc-1"></div>`);
    const solver = { solve: vi.fn(async () => "HC-TOKEN") };
    const r = await solveCaptchaOnPage(page, solver);
    expect(r).toEqual({ solved: true, type: "hcaptcha" });
    expect(solver.solve).toHaveBeenCalledWith({ type: "hcaptcha", sitekey: "hc-1", url: "https://target.test/login" });
    // a token was injected via a page.evaluate(string) expression (bundler-proof, no fn ref)
    expect(page.evals.length).toBe(1);
    expect(page.evals[0]!).toContain("HC-TOKEN");
    expect(page.evals[0]!).toContain("h-captcha-response");
  });

  it("no-ops (solved:false) when there is no captcha", async () => {
    const page = fakePage(`<html><h1>fine</h1></html>`);
    const solver = { solve: vi.fn() };
    const r = await solveCaptchaOnPage(page, solver);
    expect(r).toEqual({ solved: false });
    expect(solver.solve).not.toHaveBeenCalled();
  });
});

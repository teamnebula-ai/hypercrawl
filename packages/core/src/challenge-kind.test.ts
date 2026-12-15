import { describe, expect, it } from "vitest";
import { challengeKind, challengeWaitMs, staticBlockWaitMs, DEFAULT_CHALLENGE_WAIT_MS, DEFAULT_STATIC_BLOCK_WAIT_MS } from "./challenge-kind.js";

const cloudflare =
  '<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={cvId:"3"}</script>' +
  '<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>';
const awsWaf = '<html><head><title></title><script>window.gokuProps={"key":"x"}</script></head><body></body></html>';
const dataDome =
  '<html><head><title>nytimes.com</title></head><body><script>var dd={"cid":"x","host":"geo.captcha-delivery.com"}</script>' +
  '<script src="https://ct.captcha-delivery.com/c.js"></script></body></html>';
const akamaiDenied =
  "<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1>You don't have permission to access this server." +
  "<p>Reference #18.ccd50b17.1700000000.1a2b3c4</p></body></html>";
const perimeterX = '<html><body><div id="px-captcha"></div></body></html>';
const emptyShell = "<html><head><title></title></head><body><div id='root'></div></body></html>";

describe("challengeKind", () => {
  it("calls a Cloudflare or AWS WAF interstitial self-solving: a browser can earn the token and reload", () => {
    expect(challengeKind(cloudflare)).toBe("self-solving");
    expect(challengeKind(awsWaf)).toBe("self-solving");
  });

  it("calls a captcha gate, a denial page and an empty shell static: waiting does not change them", () => {
    expect(challengeKind(dataDome)).toBe("static");
    expect(challengeKind(akamaiDenied)).toBe("static");
    expect(challengeKind(perimeterX)).toBe("static");
    expect(challengeKind(emptyShell)).toBe("static");
  });
});

describe("challenge wait settings", () => {
  it("defaults to a short wait for a self-solving challenge and a shorter one for a static block", () => {
    expect(DEFAULT_CHALLENGE_WAIT_MS).toBe(8_000);
    expect(DEFAULT_STATIC_BLOCK_WAIT_MS).toBe(3_000);
    expect(challengeWaitMs({})).toBe(DEFAULT_CHALLENGE_WAIT_MS);
    expect(staticBlockWaitMs({})).toBe(DEFAULT_STATIC_BLOCK_WAIT_MS);
  });

  it("reads HYPERCRAWL_CHALLENGE_WAIT_MS and HYPERCRAWL_STATIC_BLOCK_WAIT_MS, ignoring junk", () => {
    expect(challengeWaitMs({ HYPERCRAWL_CHALLENGE_WAIT_MS: "20000" })).toBe(20_000);
    expect(staticBlockWaitMs({ HYPERCRAWL_STATIC_BLOCK_WAIT_MS: "0" })).toBe(0);
    expect(challengeWaitMs({ HYPERCRAWL_CHALLENGE_WAIT_MS: "soon" })).toBe(DEFAULT_CHALLENGE_WAIT_MS);
    expect(staticBlockWaitMs({ HYPERCRAWL_STATIC_BLOCK_WAIT_MS: "-5" })).toBe(DEFAULT_STATIC_BLOCK_WAIT_MS);
  });
});

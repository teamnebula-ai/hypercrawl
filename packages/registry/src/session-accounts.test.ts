import { describe, expect, it } from "vitest";
import { isLoginWall, sessionAccount } from "./session-accounts.js";

const c = (name: string, value: string) => ({ name, value, domain: ".x.com", path: "/" });

describe("sessionAccount", () => {
  it("reads the X account id from twid", () => {
    expect(sessionAccount("x.com", [c("auth_token", "a"), c("twid", '"u%3D12345"')])).toEqual({
      known: true, signedIn: true, account: "12345",
    });
  });

  it("reads the Instagram account id from ds_user_id, on a subdomain too", () => {
    expect(sessionAccount("www.instagram.com", [c("sessionid", "s"), c("ds_user_id", "77")])).toEqual({
      known: true, signedIn: true, account: "77",
    });
  });

  it("calls a known site without its auth cookie signed out", () => {
    expect(sessionAccount("x.com", [c("guest_id", "g"), c("twid", "u%3D1")])).toEqual({
      known: true, signedIn: false, missing: ["auth_token"],
    });
    expect(sessionAccount("instagram.com", [c("sessionid", ""), c("csrftoken", "t")])).toMatchObject({
      signedIn: false, missing: ["sessionid"],
    });
    expect(sessionAccount("facebook.com", [c("c_user", "9")])).toMatchObject({ signedIn: false, missing: ["xs"] });
  });

  it("keeps a signed-in login with no id cookie under a fixed key", () => {
    expect(sessionAccount("x.com", [c("auth_token", "a")])).toEqual({ known: true, signedIn: true, account: "unknown" });
  });

  it("leaves other sites at one session per domain", () => {
    expect(sessionAccount("example.com", [c("sid", "1")])).toEqual({ known: false, account: "" });
    expect(sessionAccount("notx.com", [c("sid", "1")])).toEqual({ known: false, account: "" });
  });
});

describe("isLoginWall", () => {
  it("spots each site's login page", () => {
    expect(isLoginWall("https://x.com/i/flow/login?redirect_after_login=%2Fgarrytan")).toBe(true);
    expect(isLoginWall("https://www.instagram.com/accounts/login/?next=%2Fgarrytan%2F")).toBe(true);
    expect(isLoginWall("https://www.facebook.com/login.php?next=x")).toBe(true);
    expect(isLoginWall("https://www.tiktok.com/login")).toBe(true);
  });

  it("does not flag ordinary pages", () => {
    expect(isLoginWall("https://x.com/garrytan")).toBe(false);
    expect(isLoginWall("https://www.instagram.com/garrytan/")).toBe(false);
    expect(isLoginWall("https://example.com/login")).toBe(false);
    expect(isLoginWall("not a url")).toBe(false);
  });
});

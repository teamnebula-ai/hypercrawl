import { describe, expect, it } from "vitest";
import { parseProxyUrl, withProxySession } from "./proxy.js";

const APIFY = "http://groups-RESIDENTIAL,country-US:secret@proxy.apify.com:8000";

describe("withProxySession", () => {
  it("keeps dedicated IP proxy credentials unchanged when a session is requested", () => {
    const proxy = { server: "http://192.0.2.1:12323", username: "user", password: "secret" };
    expect(withProxySession(proxy, "browser-session")).toEqual(proxy);
  });

  // The failure this prevents, seen on LinkedIn: with a rotating exit, the
  // password POST and the 2FA callback arrive from different cities, the site
  // reads it as credential stuffing, and the login is refused. One attempt
  // reached a normal 2FA prompt; the next was rejected at the form, with
  // nothing changed but the exit IP.
  it("appends the session parameter providers expect", () => {
    const pinned = withProxySession({ server: "http://p:8000", username: "groups-RESIDENTIAL,country-US" }, "acmelogin");
    expect(pinned?.username).toBe("groups-RESIDENTIAL,country-US,session-acmelogin");
  });

  it("leaves an explicit session alone rather than repinning it", () => {
    const already = { server: "http://p:8000", username: "groups-RESIDENTIAL,session-mine" };
    expect(withProxySession(already, "other")?.username).toBe("groups-RESIDENTIAL,session-mine");
  });

  it("does not invent a username for IP-allowlisted proxies", () => {
    // Providers that authenticate by IP have no userinfo; adding one would
    // break the auth rather than pin anything.
    const noUser = { server: "http://p:8000" };
    expect(withProxySession(noUser, "x")).toEqual(noUser);
  });

  it("passes the proxy through untouched when no session is asked for", () => {
    const p = { server: "http://p:8000", username: "u", password: "pw" };
    expect(withProxySession(p, undefined)).toEqual(p);
  });

  it("strips characters providers reject, and skips when nothing survives", () => {
    expect(withProxySession({ server: "s", username: "u" }, "a b/c@d")?.username).toBe("u,session-abcd");
    expect(withProxySession({ server: "s", username: "u" }, "!!!")?.username).toBe("u");
  });

  it("caps a long id rather than sending an oversized username", () => {
    const long = "x".repeat(80);
    expect(withProxySession({ server: "s", username: "u" }, long)?.username).toBe(`u,session-${"x".repeat(32)}`);
  });

  it("preserves the password", () => {
    expect(withProxySession({ server: "s", username: "u", password: "pw" }, "id")?.password).toBe("pw");
  });
});

describe("parseProxyUrl with a session", () => {
  it("pins from the explicit argument", () => {
    expect(parseProxyUrl(APIFY, "acmelogin", {})?.username).toBe("groups-RESIDENTIAL,country-US,session-acmelogin");
  });

  it("pins from HYPERCRAWL_PROXY_SESSION when no argument is given", () => {
    expect(parseProxyUrl(APIFY, undefined, { HYPERCRAWL_PROXY_SESSION: "fromenv" })?.username).toBe(
      "groups-RESIDENTIAL,country-US,session-fromenv",
    );
  });

  it("rotates as before when neither is set", () => {
    expect(parseProxyUrl(APIFY, undefined, {})?.username).toBe("groups-RESIDENTIAL,country-US");
  });

  it("still decodes reserved characters in credentials", () => {
    const p = parseProxyUrl("http://user%40name:p%40ss@host:1080", undefined, {});
    expect(p?.username).toBe("user@name");
    expect(p?.password).toBe("p@ss");
  });

  it("returns undefined for empty or unparseable input", () => {
    expect(parseProxyUrl(undefined, "x", {})).toBeUndefined();
    expect(parseProxyUrl("not a url", "x", {})).toBeUndefined();
  });
});

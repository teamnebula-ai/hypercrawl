import { describe, it, expect } from "vitest";
import {
  acceptLanguageFor,
  createBrowserIdentity,
  defaultBrowserIdentity,
  identityContextOptions,
  localeForCountry,
  seededRng,
  timezoneForGeo,
} from "./identity.js";
import { FINGERPRINT_PROFILES } from "./fingerprint.js";

describe("acceptLanguageFor", () => {
  it("formats Chrome's q-values", () => {
    expect(acceptLanguageFor(["en-US", "en"])).toBe("en-US,en;q=0.9");
    expect(acceptLanguageFor(["de-DE", "de", "en-US", "en"])).toBe("de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7");
  });
});

describe("seededRng", () => {
  it("is deterministic per seed and differs across seeds", () => {
    const a = seededRng("acct-1");
    const b = seededRng("acct-1");
    const c = seededRng("acct-2");
    const xs = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(xs);
    expect([c(), c(), c()]).not.toEqual(xs);
    for (const x of xs) expect(x >= 0 && x < 1).toBe(true);
  });
});

describe("createBrowserIdentity", () => {
  const host = { os: "macOS" as const, architecture: "arm" as const };

  it("is stable for the same identity id (same device every session)", () => {
    const a = createBrowserIdentity({ id: "tenant:linkedin:alice", ...host });
    const b = createBrowserIdentity({ id: "tenant:linkedin:alice", ...host });
    expect(b).toEqual(a);
  });

  it("spreads different ids across the profile pool", () => {
    const linux = { os: "Linux" as const, architecture: "x86" as const };
    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) seen.add(createBrowserIdentity({ id: `acct-${i}`, ...linux }).profile.webglRenderer);
    expect(seen.size).toBeGreaterThan(1);
  });

  it("keeps the device on the running browser's OS and CPU", () => {
    for (let i = 0; i < 20; i++) {
      const id = createBrowserIdentity({ id: `acct-${i}`, os: "Windows", architecture: "x86" });
      expect(id.profile.os).toBe("Windows");
      expect(id.profile.architecture).toBe("x86");
    }
  });

  it("derives a viewport that fits inside the screen, with a realistic pixel ratio", () => {
    for (const p of FINGERPRINT_PROFILES) {
      const id = createBrowserIdentity({ id: `x-${p.webglRenderer}`, os: p.os, architecture: p.architecture });
      expect(id.viewport.width).toBeLessThanOrEqual(id.screen.availWidth);
      expect(id.viewport.height).toBeLessThan(id.screen.availHeight);
      expect(id.screen.width).toBe(id.profile.screen.width);
      if (id.profile.os === "macOS") expect(id.deviceScaleFactor).toBe(2);
      else expect(id.deviceScaleFactor).toBe(1);
    }
  });

  it("matches timezone, locale and Accept-Language to the exit geo", () => {
    const berlin = createBrowserIdentity({ id: "a", ...host, geo: { country: "DE", city: "Berlin" } });
    expect(berlin.timezoneId).toBe("Europe/Berlin");
    expect(berlin.locale).toBe("de-DE");
    expect(berlin.languages).toEqual(["de-DE", "de", "en-US", "en"]);
    expect(berlin.acceptLanguage).toBe("de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7");

    const portland = createBrowserIdentity({ id: "a", ...host, geo: { country: "us", region: "OR", city: "Portland" } });
    expect(portland.timezoneId).toBe("America/Los_Angeles");
    expect(portland.locale).toBe("en-US");
    expect(portland.acceptLanguage).toBe("en-US,en;q=0.9");

    const london = createBrowserIdentity({ id: "a", ...host, geo: { country: "gb" } });
    expect(london.timezoneId).toBe("Europe/London");
    expect(london.languages).toEqual(["en-GB", "en"]);
  });

  it("lets the owner keep their language while the timezone follows the exit", () => {
    const id = createBrowserIdentity({ id: "a", ...host, geo: { country: "de", city: "berlin" }, locale: "en-US" });
    expect(id.locale).toBe("en-US");
    expect(id.acceptLanguage).toBe("en-US,en;q=0.9");
    expect(id.timezoneId).toBe("Europe/Berlin");
  });

  it("an explicit timezone wins over the geo table", () => {
    const id = createBrowserIdentity({ id: "a", ...host, geo: { country: "us" }, timezoneId: "America/Chicago" });
    expect(id.timezoneId).toBe("America/Chicago");
  });

  it("the seed does not depend on geo: moving an account keeps its device", () => {
    const a = createBrowserIdentity({ id: "acct", ...host, geo: { country: "us" } });
    const b = createBrowserIdentity({ id: "acct", ...host, geo: { country: "de" } });
    expect(b.profile).toEqual(a.profile);
    expect(b.viewport).toEqual(a.viewport);
  });
});

describe("timezoneForGeo / localeForCountry", () => {
  it("resolves US states by code or name, multi-zone countries by city, single-zone countries directly", () => {
    expect(timezoneForGeo({ country: "us", region: "ny" })).toBe("America/New_York");
    expect(timezoneForGeo({ country: "US", region: "Texas" })).toBe("America/Chicago");
    expect(timezoneForGeo({ country: "us", city: "Denver" })).toBe("America/Denver");
    expect(timezoneForGeo({ country: "us", city: "san francisco" })).toBe("America/Los_Angeles");
    expect(timezoneForGeo({ country: "fr" })).toBe("Europe/Paris");
    expect(timezoneForGeo({ country: "au", city: "Perth" })).toBe("Australia/Perth");
    expect(timezoneForGeo({ country: "zz" })).toBeUndefined();
    expect(timezoneForGeo({})).toBeUndefined();
  });

  it("maps a country to its locale; unknown countries keep en-US", () => {
    expect(localeForCountry("br").locale).toBe("pt-BR");
    expect(localeForCountry("JP").languages).toEqual(["ja-JP", "ja", "en-US", "en"]);
    expect(localeForCountry("zz").locale).toBe("en-US");
  });
});

describe("defaultBrowserIdentity / identityContextOptions", () => {
  it("the default is realistic and self-consistent (locale, header and languages agree)", () => {
    const d = defaultBrowserIdentity();
    expect(d.locale).toBe("en-US");
    expect(d.acceptLanguage).toBe("en-US,en;q=0.9");
    expect(d.languages[0]).toBe(d.locale);
    expect(d.viewport.width).toBeLessThanOrEqual(d.screen.availWidth);
    expect(defaultBrowserIdentity()).toEqual(d);
  });

  it("produces native context options: locale, timezone, header, viewport, screen, DPR", () => {
    const id = createBrowserIdentity({ id: "a", os: "macOS", architecture: "arm", geo: { country: "de", city: "berlin" } });
    const o = identityContextOptions(id);
    expect(o.locale).toBe("de-DE");
    expect(o.timezoneId).toBe("Europe/Berlin");
    expect(o.extraHTTPHeaders).toEqual({ "Accept-Language": "de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7" });
    expect(o.viewport).toEqual(id.viewport);
    expect(o.screen).toEqual({ width: id.screen.width, height: id.screen.height });
    expect(o.deviceScaleFactor).toBe(2);
  });

  it("omits timezoneId when the identity has none (the host's zone stays)", () => {
    const o = identityContextOptions(createBrowserIdentity({ id: "a", os: "Linux", architecture: "x86" }));
    expect("timezoneId" in o).toBe(false);
  });
});

describe("accountBrowserIdentity", () => {
  it("seeds from tenant:platform:label on this host's OS/CPU and follows the account's exit geo", async () => {
    const { accountBrowserIdentity } = await import("./identity.js");
    const a = accountBrowserIdentity({ tenantId: "t", platform: "reddit", label: "me", geo: { country: "us", region: "wa" } });
    const again = accountBrowserIdentity({ tenantId: "t", platform: "reddit", label: "me", geo: { country: "us", region: "wa" } });
    expect(again).toEqual(a);
    expect(a.id).toBe("t:reddit:me");
    expect(a.timezoneId).toBe("America/Los_Angeles");
    const host = process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : "Linux";
    expect(a.profile.os).toBe(host);
    expect(accountBrowserIdentity({ tenantId: "t", platform: "reddit", label: "other" }).id).not.toBe(a.id);
  });

  it("without a stored exit geo, falls back to the operator's home geo (HYPERCRAWL_PROXY_HOME_GEO), the geo the exit was pinned with", async () => {
    const { accountBrowserIdentity } = await import("./identity.js");
    const env = { HYPERCRAWL_PROXY_HOME_GEO: "de//berlin" };
    const a = accountBrowserIdentity({ tenantId: "t", platform: "x", label: "me", env });
    expect(a.timezoneId).toBe("Europe/Berlin");
    expect(a.locale).toBe("de-DE");
    expect(a.acceptLanguage).toMatch(/^de-DE,de;q=0\.9/);
    // A stored geo (what the exit was actually filled with) wins over the home geo.
    const b = accountBrowserIdentity({ tenantId: "t", platform: "x", label: "me", geo: { country: "us", city: "seattle" }, env });
    expect(b.timezoneId).toBe("America/Los_Angeles");
    expect(b.locale).toBe("en-US");
    // An empty stored geo ({}), as a fixed exit is recorded, also falls back.
    expect(accountBrowserIdentity({ tenantId: "t", platform: "x", label: "me", geo: {}, env }).timezoneId).toBe("Europe/Berlin");
    // Same device either way: only geo-derived fields move.
    expect(b.profile).toEqual(a.profile);
    expect(b.screen).toEqual(a.screen);
    // No geo anywhere: host timezone (undefined), en-US.
    const c = accountBrowserIdentity({ tenantId: "t", platform: "x", label: "me", env: {} });
    expect(c.timezoneId).toBeUndefined();
    expect(c.locale).toBe("en-US");
  });

  it("different accounts on one host draw different devices (not one shared bundle)", async () => {
    const { accountBrowserIdentity } = await import("./identity.js");
    const devices = new Set(
      Array.from({ length: 20 }, (_, i) => {
        const id = accountBrowserIdentity({ tenantId: "t", platform: "x", label: `acct-${i}`, env: {} });
        return JSON.stringify([id.profile.webglRenderer, id.screen, id.viewport, id.profile.hardwareConcurrency]);
      }),
    );
    expect(devices.size).toBeGreaterThan(1);
  });
});

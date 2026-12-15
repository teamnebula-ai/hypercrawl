import { describe, it, expect } from "vitest";
import { fillProxyGeo, parseProxyGeo, ProxyGeoError, proxyTemplateGeoParts, unfilledProxyPlaceholders } from "./proxy-geo.js";

const T = "http://u-{session}-country-{country}-region-{region}-city-{city}:pw@proxy.test:1";

describe("fillProxyGeo", () => {
  it("fills country/region/city with today's lower-alnum normalisation and reports what it used", () => {
    const r = fillProxyGeo("http://u-country-{country}-city-{city}:pw@proxy.test:1", { country: "US", city: "New York" });
    expect(r.proxyUrl).toBe("http://u-country-us-city-newyork:pw@proxy.test:1");
    expect(r.proxyGeo).toEqual({ country: "us", city: "newyork" });
  });

  it("supports the underscore and dash spellings providers use for multi-word cities", () => {
    const t = "http://u-city-{city}:pw@proxy.test:1";
    expect(fillProxyGeo(t, { city: "New York" }, { case: "lower-underscore" }).proxyUrl).toContain("city-new_york");
    expect(fillProxyGeo(t, { city: "San  José" }, { case: "lower-dash" }).proxyUrl).toContain("city-san-jos");
  });

  it("leaves a URL without geo placeholders alone (null geo)", () => {
    expect(fillProxyGeo("http://u:p@proxy.test:1", { country: "us" })).toEqual({ proxyUrl: "http://u:p@proxy.test:1", proxyGeo: null });
  });

  it("throws a geo error naming the missing part instead of leaving a literal placeholder", () => {
    expect(() => fillProxyGeo(T, { country: "us" })).toThrow(ProxyGeoError);
    expect(() => fillProxyGeo(T, { country: "us" })).toThrow(/geo\.region is required by the configured proxy/);
  });

  it("does not touch {session}", () => {
    expect(fillProxyGeo(T, { country: "us", region: "or", city: "portland" }).proxyUrl).toContain("{session}");
  });
});

describe("helpers", () => {
  it("lists the geo parts a template needs", () => {
    expect(proxyTemplateGeoParts(T)).toEqual(["country", "region", "city"]);
    expect(proxyTemplateGeoParts("http://u:p@h:1")).toEqual([]);
  });

  it("finds unfilled placeholders", () => {
    expect(unfilledProxyPlaceholders("http://u-{city}-{session}:p@h:1")).toEqual(["city", "session"]);
    expect(unfilledProxyPlaceholders("http://u:p@h:1")).toEqual([]);
  });

  it("parses an owner home geo written country/region/city", () => {
    expect(parseProxyGeo("us/or/portland")).toEqual({ country: "us", region: "or", city: "portland" });
    expect(parseProxyGeo("de//berlin")).toEqual({ country: "de", city: "berlin" });
    expect(parseProxyGeo("gb")).toEqual({ country: "gb" });
    expect(parseProxyGeo("")).toBeUndefined();
    expect(parseProxyGeo(undefined)).toBeUndefined();
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EgressDeniedError,
  assertAllowedUrl,
  classifyAddress,
  createEgressRequestCheck,
  installEgressRouteGuard,
  isAllowedUrl,
  isPublicAddress,
  parseIPv6,
  resolveAllowedUrl,
  setEgressResolver,
  type EgressAddress,
} from "./egress.js";

const answers = (map: Record<string, EgressAddress[] | Error>) => async (host: string) => {
  const hit = map[host];
  if (hit instanceof Error) throw hit;
  if (!hit) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  return hit;
};
const v4 = (address: string): EgressAddress => ({ address, family: 4 });
const v6 = (address: string): EgressAddress => ({ address, family: 6 });

afterEach(() => {
  setEgressResolver(null);
  vi.unstubAllEnvs();
});

describe("classifyAddress: IPv4 ranges", () => {
  it.each([
    ["0.0.0.0", "unspecified"], ["0.1.2.3", "unspecified"],
    ["10.0.0.1", "RFC1918"], ["172.16.0.1", "RFC1918"], ["172.31.255.255", "RFC1918"], ["192.168.1.1", "RFC1918"],
    ["100.64.0.1", "CGNAT"], ["100.127.255.254", "CGNAT"],
    ["127.0.0.1", "loopback"], ["127.255.0.9", "loopback"],
    ["169.254.169.254", "link-local"], ["169.254.0.1", "link-local"],
    ["192.0.0.1", "IETF"], ["192.0.0.170", "IETF"],
    ["192.0.2.1", "documentation"], ["198.51.100.7", "documentation"], ["203.0.113.9", "documentation"],
    ["198.18.0.1", "benchmarking"], ["198.19.255.1", "benchmarking"],
    ["224.0.0.1", "multicast"], ["239.255.255.250", "multicast"],
    ["240.0.0.1", "reserved"], ["255.255.255.255", "reserved"],
    ["192.88.99.1", "6to4 relay"],
  ])("refuses %s (%s)", (address, label) => {
    expect(classifyAddress(address)).toMatch(new RegExp(label, "i"));
  });

  it.each(["8.8.8.8", "1.1.1.1", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1", "198.20.0.1", "192.0.1.1", "93.184.216.34"])(
    "allows public %s", (address) => {
      expect(classifyAddress(address)).toBeNull();
      expect(isPublicAddress(address)).toBe(true);
    });
});

describe("classifyAddress: IPv6 forms", () => {
  it.each([
    "::", "::1", "[::1]", "0:0:0:0:0:0:0:1",
    "fc00::1", "fd12:3456:789a::1", "fe80::1", "febf::1", "fec0::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe",
    "::ffff:0:192.168.0.1", "::a9fe:a9fe", "::10.0.0.1",
    "64:ff9b::7f00:1", "64:ff9b::10.1.2.3", "64:ff9b::a9fe:a9fe", "64:ff9b:1::1",
    "2002:7f00:1::", "2002:a00:1::1", "2002:c0a8:101::1", "2002:a9fe:a9fe::",
    "2001::1", "2001:0:4136:e378::1", "2001:db8::1", "2001:10::1", "3fff::1",
    "100::1", "fe80::1%eth0", "not-an-ip", "1:2:3",
  ])("refuses %s", (address) => {
    expect(classifyAddress(address)).not.toBeNull();
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(["2606:4700:4700::1111", "2a00:1450:4001:80b::200e", "64:ff9b::808:808", "64:ff9b::8.8.8.8", "2002:808:808::1", "::ffff:8.8.8.8"])(
    "allows public %s", (address) => {
      expect(classifyAddress(address)).toBeNull();
    });

  it("parses compressed, dotted and full forms", () => {
    expect(parseIPv6("::ffff:1.2.3.4")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x102, 0x304]);
    expect(parseIPv6("1::")).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    expect(parseIPv6("1:2:3:4:5:6:7:8")).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(parseIPv6("1::2::3")).toBeNull();
    expect(parseIPv6("::ffff:1.2.3.999")).toBeNull();
  });
});

describe("assertAllowedUrl", () => {
  const resolver = answers({
    "public.example": [v4("93.184.216.34"), v6("2606:4700::1")],
    "mixed.example": [v4("93.184.216.34"), v4("10.0.0.5")],
    "mixed6.example": [v6("2606:4700::1"), v6("::ffff:127.0.0.1")],
    "metadata.example": [v4("169.254.169.254")],
    "nat64.example": [v6("64:ff9b::a00:1")],
    "lying.example": [{ address: "10.0.0.1", family: 6 }],
    "empty.example": [],
  });

  it("allows a host whose every answer is public", async () => {
    const target = await resolveAllowedUrl("https://public.example/path", { resolver, allowPrivate: false });
    expect(target.hostname).toBe("public.example");
    expect(target.addresses).toHaveLength(2);
  });

  it.each(["mixed.example", "mixed6.example", "metadata.example", "nat64.example", "lying.example"])(
    "refuses %s when any answer is private", async (host) => {
      await expect(assertAllowedUrl(`https://${host}/`, { resolver, allowPrivate: false })).rejects.toBeInstanceOf(EgressDeniedError);
    });

  it.each([
    "file:///etc/passwd", "ftp://public.example/", "data:text/html,hi", "javascript:alert(1)", "chrome://settings",
    "gopher://public.example/", "not a url",
  ])("refuses non-http scheme or malformed URL %s", async (url) => {
    await expect(assertAllowedUrl(url, { resolver, allowPrivate: false })).rejects.toThrow(/egress denied/);
  });

  it.each([
    "http://127.0.0.1/", "http://127.1/", "http://2130706433/", "http://0x7f000001/", "http://0/",
    "http://[::1]:8080/", "http://[::ffff:127.0.0.1]/", "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1/", "http://192.168.0.1/", "http://100.64.0.1/", "http://192.0.0.8/",
    "http://[fd00::1]/", "http://[64:ff9b::a9fe:a9fe]/", "http://[2002:a9fe:a9fe::]/",
    "http://localhost:3000/", "http://LOCALHOST./", "http://app.localhost/",
  ])("refuses private literal or loopback name %s without DNS", async (url) => {
    const never = vi.fn(async () => [v4("93.184.216.34")]);
    await expect(assertAllowedUrl(url, { resolver: never, allowPrivate: false })).rejects.toBeInstanceOf(EgressDeniedError);
    expect(never).not.toHaveBeenCalled();
  });

  it("allows a public IP literal without DNS", async () => {
    const never = vi.fn();
    await expect(assertAllowedUrl("https://8.8.8.8/", { resolver: never, allowPrivate: false })).resolves.toBeInstanceOf(URL);
    expect(never).not.toHaveBeenCalled();
  });

  it("fails closed on unresolvable hosts by default and opens only when asked", async () => {
    await expect(assertAllowedUrl("https://nx.example/", { resolver, allowPrivate: false })).rejects.toThrow(/could not be resolved/);
    await expect(assertAllowedUrl("https://empty.example/", { resolver, allowPrivate: false })).rejects.toThrow(/no addresses/);
    const target = await resolveAllowedUrl("https://nx.example/", { resolver, allowPrivate: false, unresolved: "allow" });
    expect(target.addresses).toEqual([]);
  });

  it("times out a hanging resolver", async () => {
    const hang = () => new Promise<EgressAddress[]>(() => {});
    await expect(assertAllowedUrl("https://slow.example/", { resolver: hang, allowPrivate: false, timeoutMs: 20 }))
      .rejects.toThrow(/timed out/);
  });

  it("uses a process-wide resolver set for tests", async () => {
    setEgressResolver(answers({ "x.example": [v4("10.1.1.1")] }));
    expect(await isAllowedUrl("https://x.example/", { allowPrivate: false })).toBe(false);
    setEgressResolver(answers({ "x.example": [v4("1.2.3.4")] }));
    expect(await isAllowedUrl("https://x.example/", { allowPrivate: false })).toBe(true);
  });

  describe("HYPERCRAWL_ALLOW_PRIVATE_NETWORK escape hatch", () => {
    it("is off by default", async () => {
      vi.stubEnv("HYPERCRAWL_ALLOW_PRIVATE_NETWORK", "");
      expect(await isAllowedUrl("http://127.0.0.1:8080/", { resolver })).toBe(false);
    });

    it("lifts address checks but never the scheme check", async () => {
      vi.stubEnv("HYPERCRAWL_ALLOW_PRIVATE_NETWORK", "1");
      expect(await isAllowedUrl("http://127.0.0.1:8080/", { resolver })).toBe(true);
      expect(await isAllowedUrl("http://localhost/", { resolver })).toBe(true);
      expect(await isAllowedUrl("https://metadata.example/", { resolver })).toBe(true);
      expect(await isAllowedUrl("file:///etc/passwd", { resolver })).toBe(false);
    });

    it("is ignored by callers that pass allowPrivate:false (public tools, webhooks)", async () => {
      vi.stubEnv("HYPERCRAWL_ALLOW_PRIVATE_NETWORK", "1");
      expect(await isAllowedUrl("http://127.0.0.1/", { resolver, allowPrivate: false })).toBe(false);
    });
  });
});

describe("installEgressRouteGuard", () => {
  const resolver = answers({
    "public.example": [v4("93.184.216.34")],
    "evil.example": [v4("169.254.169.254")],
  });

  function fakeRoute(url: string) {
    return {
      request: () => ({ url: () => url }),
      abort: vi.fn(async (_code?: string) => {}),
      continue: vi.fn(async () => {}),
      fallback: vi.fn(async () => {}),
    };
  }

  it("aborts refused Playwright requests and continues allowed ones", async () => {
    let handler: ((route: ReturnType<typeof fakeRoute>) => Promise<void>) | undefined;
    const context = { route: vi.fn(async (_p: string, h: typeof handler) => { handler = h; }) };
    const blocked: string[] = [];
    expect(await installEgressRouteGuard(context, { resolver, allowPrivate: false, onBlocked: (u) => blocked.push(u) })).toBe(true);
    expect(context.route).toHaveBeenCalledWith("**/*", expect.any(Function));

    const ok = fakeRoute("https://public.example/app.js");
    await handler!(ok);
    expect(ok.continue).toHaveBeenCalled();
    expect(ok.abort).not.toHaveBeenCalled();

    for (const url of ["http://169.254.169.254/latest/meta-data/", "https://evil.example/", "http://localhost:9867/", "file:///etc/passwd"]) {
      const bad = fakeRoute(url);
      await handler!(bad);
      expect(bad.abort).toHaveBeenCalledWith("blockedbyclient");
      expect(bad.continue).not.toHaveBeenCalled();
    }
    expect(blocked).toHaveLength(4);

    const inline = fakeRoute("data:image/png;base64,AAAA");
    await handler!(inline);
    expect(inline.continue).toHaveBeenCalled();
  });

  it("defers allowed requests with fallback when asked", async () => {
    let handler: ((route: ReturnType<typeof fakeRoute>) => Promise<void>) | undefined;
    const page = { route: async (_p: string, h: typeof handler) => { handler = h; } };
    await installEgressRouteGuard(page, { resolver, allowPrivate: false, allowWith: "fallback" });
    const ok = fakeRoute("https://public.example/");
    await handler!(ok);
    expect(ok.fallback).toHaveBeenCalled();
    expect(ok.continue).not.toHaveBeenCalled();
  });

  it("closes the page when a Playwright redirect lands on a refused destination", async () => {
    let onRequest: ((req: unknown) => void) | undefined;
    const pageClose = vi.fn(async () => {});
    const context = {
      route: async () => {},
      on: (_e: string, l: (req: unknown) => void) => { onRequest = l; },
    };
    await installEgressRouteGuard(context, { resolver, allowPrivate: false });
    const frame = { page: () => ({ close: pageClose }) };
    // A first-hop request is the route handler's job; only redirect hops are watched here.
    onRequest!({ url: () => "http://10.0.0.1/", redirectedFrom: () => null, frame: () => frame });
    onRequest!({ url: () => "https://public.example/next", redirectedFrom: () => ({}), frame: () => frame });
    await new Promise((r) => setTimeout(r, 0));
    expect(pageClose).not.toHaveBeenCalled();
    onRequest!({ url: () => "http://169.254.169.254/", redirectedFrom: () => ({}), frame: () => frame });
    await vi.waitFor(() => expect(pageClose).toHaveBeenCalledTimes(1));
  });

  it("checks every Puppeteer request, including redirect hops, cooperatively", async () => {
    let onRequest: ((req: unknown) => void) | undefined;
    const page = {
      setRequestInterception: vi.fn(async () => {}),
      on: (_e: string, l: (req: unknown) => void) => { onRequest = l; },
    };
    await installEgressRouteGuard(page, { resolver, allowPrivate: false });
    expect(page.setRequestInterception).toHaveBeenCalledWith(true);

    const make = (url: string) => {
      const actions: Array<() => unknown> = [];
      return {
        url: () => url,
        isInterceptResolutionHandled: () => false,
        continueRequestOverrides: () => ({}),
        continue: vi.fn(async () => {}),
        abort: vi.fn(async () => {}),
        enqueueInterceptAction: (a: () => unknown) => actions.push(a),
        run: async () => { for (const a of actions) await a(); },
      };
    };
    const ok = make("https://public.example/");
    onRequest!(ok);
    await ok.run();
    expect(ok.continue).toHaveBeenCalledWith({}, 0);

    const hop = make("http://169.254.169.254/latest/");
    onRequest!(hop);
    await hop.run();
    expect(hop.abort).toHaveBeenCalledWith("blockedbyclient", 1000);
    expect(hop.continue).not.toHaveBeenCalled();
  });

  it("is a no-op under the escape hatch or without an interception surface", async () => {
    const context = { route: vi.fn() };
    expect(await installEgressRouteGuard(context, { allowPrivate: true })).toBe(false);
    expect(context.route).not.toHaveBeenCalled();
    expect(await installEgressRouteGuard({}, { allowPrivate: false })).toBe(false);
  });

  it("caches verdicts per origin", async () => {
    const spy = vi.fn(resolver);
    const check = createEgressRequestCheck({ resolver: spy, allowPrivate: false });
    expect(await check("https://public.example/a")).toBeNull();
    expect(await check("https://public.example/b")).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await check("https://evil.example/")).toMatch(/link-local/);
  });
});

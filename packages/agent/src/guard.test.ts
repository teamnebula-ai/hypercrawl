import { describe, expect, it } from "vitest";
import {
  createGuard,
  check,
  checkLocation,
  defaultAllowActions,
  hostAllowed,
  READ_ONLY_ACTIONS,
} from "./guard.js";
import { ALL_TOOL_TYPES } from "./tools.js";
import type { GuardConfig, GuardState, ToolCall } from "./types.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeConfig(overrides: Partial<GuardConfig> = {}): GuardConfig {
  return {
    allowDomains: ["example.com"],
    allowActions: ["navigate", "read_page", "click", "type", "finish"],
    maxSteps: 10,
    maxUsd: 1.0,
    timeoutMs: 60_000,
    ...overrides,
  };
}

function makeState(overrides: Partial<GuardState> = {}): GuardState {
  return {
    steps: 0,
    usdSpent: 0,
    startedAtMs: 1_000,
    now: 1_000,
    ...overrides,
  };
}

function navCall(url: string): ToolCall {
  return { id: "t1", name: "navigate", input: { url } };
}

function openTabCall(input: unknown): ToolCall {
  return { id: "t3", name: "open_tab", input };
}

function readCall(): ToolCall {
  return { id: "t2", name: "read_page", input: {} };
}

// ---------------------------------------------------------------------------
// allowActions
// ---------------------------------------------------------------------------

describe("guard — allowActions", () => {
  it("allows an on-list, in-budget tool call", () => {
    const decision = check(readCall(), makeState(), makeConfig());
    expect(decision.allow).toBe(true);
  });

  it("denies an off-list action", () => {
    const config = makeConfig({ allowActions: ["read_page", "finish"] });
    const decision = check(navCall("https://example.com/x"), makeState(), config);
    expect(decision.allow).toBe(false);
    if (!decision.allow) expect(decision.reason).toMatch(/navigate/i);
  });
});

// ---------------------------------------------------------------------------
// allowDomains (navigate only)
// ---------------------------------------------------------------------------

describe("guard — allowDomains", () => {
  it("allows navigate to an allowlisted host", () => {
    const decision = check(
      navCall("https://example.com/path?q=1"),
      makeState(),
      makeConfig(),
    );
    expect(decision.allow).toBe(true);
  });

  it("denies navigate to an off-allowlist host (default-deny)", () => {
    const decision = check(
      navCall("https://evil.com/path"),
      makeState(),
      makeConfig(),
    );
    expect(decision.allow).toBe(false);
    if (!decision.allow) expect(decision.reason).toMatch(/evil\.com|domain|allow/i);
  });

  it("denies navigate when the URL is unparseable", () => {
    const decision = check(navCall("not a url"), makeState(), makeConfig());
    expect(decision.allow).toBe(false);
  });

  it("allows non-navigate tools regardless of the current/target domain", () => {
    // even with an empty allowDomains, read_page/click/type/finish are fine
    const config = makeConfig({ allowDomains: [] });
    expect(check(readCall(), makeState(), config).allow).toBe(true);
    expect(
      check({ id: "c", name: "click", input: { ref: "e1" } }, makeState(), config).allow,
    ).toBe(true);
    expect(
      check(
        { id: "f", name: "finish", input: { data: {} } },
        makeState(),
        config,
      ).allow,
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// allowDomains — open_tab ALSO navigates (driver.openTab loads its optional
// `url` immediately), so it must honor the same allowlist as navigate; gating
// only navigate left a trivial bypass: open the off-list page in a new tab.
// ---------------------------------------------------------------------------

describe("guard — allowDomains (open_tab)", () => {
  const config = makeConfig({
    allowActions: ["navigate", "open_tab", "read_page", "finish"],
  });

  it("allows open_tab to an allowlisted host", () => {
    const decision = check(
      openTabCall({ url: "https://example.com/two" }),
      makeState(),
      config,
    );
    expect(decision.allow).toBe(true);
  });

  it("denies open_tab to an off-allowlist host (closes the navigate-only bypass)", () => {
    const decision = check(
      openTabCall({ url: "https://evil.com/exfil" }),
      makeState(),
      config,
    );
    expect(decision.allow).toBe(false);
    if (!decision.allow) expect(decision.reason).toMatch(/evil\.com|domain|allow/i);
  });

  it("allows open_tab with no url (a blank tab performs no navigation)", () => {
    expect(check(openTabCall({}), makeState(), config).allow).toBe(true);
    expect(check(openTabCall({ waitUntil: "load" }), makeState(), config).allow).toBe(true);
  });

  it("denies open_tab when the url is present but unparseable (default-deny)", () => {
    expect(check(openTabCall({ url: "not a url" }), makeState(), config).allow).toBe(false);
    expect(check(openTabCall({ url: 42 }), makeState(), config).allow).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// allowDomains — www normalization. The production agent path builds the default
// allowDomains from a www-STRIPPED host (mcp-server: hostname.replace(/^www\./,"")),
// while every other host comparison in the repo (waterfall.splitUrl, hostOfApi,
// specialists) also strips www. The guard must match the same way, or the agent
// can't follow a same-site `www.` link (or a non-www link after a www redirect):
// allowDomains ["example.com"] vs a navigate to "www.example.com" would wrongly deny.
// www is normalized on BOTH sides so a `www.`-listed domain matches a bare host too.
// ---------------------------------------------------------------------------

describe("guard — allowDomains (www normalization)", () => {
  it("allows navigate to the www host when the allowlist has the bare domain", () => {
    // Reproduces the bug: default allowDomains=[stripped host]; the model follows a
    // www link of the SAME site. Pre-fix this was denied.
    const decision = check(
      navCall("https://www.example.com/careers/123"),
      makeState(),
      makeConfig({ allowDomains: ["example.com"] }),
    );
    expect(decision.allow).toBe(true);
  });

  it("allows navigate to the bare host when the allowlist has the www domain", () => {
    // Reverse direction: a caller-supplied www allowlist must match a bare-host nav.
    const decision = check(
      navCall("https://example.com/careers/123"),
      makeState(),
      makeConfig({ allowDomains: ["www.example.com"] }),
    );
    expect(decision.allow).toBe(true);
  });

  it("allows open_tab to the www host when the allowlist has the bare domain", () => {
    const decision = check(
      openTabCall({ url: "https://www.example.com/two" }),
      makeState(),
      makeConfig({ allowActions: ["open_tab", "read_page"], allowDomains: ["example.com"] }),
    );
    expect(decision.allow).toBe(true);
  });

  it("still denies a different domain (www stripping doesn't over-allow)", () => {
    // "www.evil.com" strips to "evil.com" ≠ "example.com" — must stay denied.
    const decision = check(
      navCall("https://www.evil.com/exfil"),
      makeState(),
      makeConfig({ allowDomains: ["example.com"] }),
    );
    expect(decision.allow).toBe(false);
  });

  it("does not strip a non-www label like www2 (distinct host stays denied)", () => {
    const decision = check(
      navCall("https://www2.example.com/x"),
      makeState(),
      makeConfig({ allowDomains: ["example.com"] }),
    );
    expect(decision.allow).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// maxSteps
// ---------------------------------------------------------------------------

describe("guard — maxSteps", () => {
  it("allows when steps are under the cap", () => {
    const decision = check(readCall(), makeState({ steps: 9 }), makeConfig({ maxSteps: 10 }));
    expect(decision.allow).toBe(true);
  });

  it("denies when steps have reached the cap", () => {
    const decision = check(readCall(), makeState({ steps: 10 }), makeConfig({ maxSteps: 10 }));
    expect(decision.allow).toBe(false);
    if (!decision.allow) expect(decision.reason).toMatch(/step/i);
  });
});

// ---------------------------------------------------------------------------
// maxUsd
// ---------------------------------------------------------------------------

describe("guard — maxUsd", () => {
  it("allows when spend is under the budget", () => {
    const decision = check(readCall(), makeState({ usdSpent: 0.99 }), makeConfig({ maxUsd: 1.0 }));
    expect(decision.allow).toBe(true);
  });

  it("denies when spend has reached the budget", () => {
    const decision = check(readCall(), makeState({ usdSpent: 1.0 }), makeConfig({ maxUsd: 1.0 }));
    expect(decision.allow).toBe(false);
    if (!decision.allow) expect(decision.reason).toMatch(/usd|cost|budget/i);
  });
});

// ---------------------------------------------------------------------------
// wall-clock timeout
// ---------------------------------------------------------------------------

describe("guard — timeout", () => {
  it("allows when within the wall-clock budget", () => {
    const state = makeState({ startedAtMs: 1_000, now: 1_000 + 59_999 });
    const decision = check(readCall(), state, makeConfig({ timeoutMs: 60_000 }));
    expect(decision.allow).toBe(true);
  });

  it("denies when the wall-clock budget is exceeded", () => {
    const state = makeState({ startedAtMs: 1_000, now: 1_000 + 60_001 });
    const decision = check(readCall(), state, makeConfig({ timeoutMs: 60_000 }));
    expect(decision.allow).toBe(false);
    if (!decision.allow) expect(decision.reason).toMatch(/time|timeout|wall/i);
  });
});

// ---------------------------------------------------------------------------
// createGuard factory
// ---------------------------------------------------------------------------

describe("createGuard", () => {
  it("returns a Guard whose check() enforces the same policy", () => {
    const guard = createGuard(makeConfig());
    expect(guard.check(readCall(), makeState()).allow).toBe(true);
    expect(guard.check(navCall("https://evil.com/"), makeState()).allow).toBe(false);
  });

  it("denies off-action through the constructed Guard", () => {
    const guard = createGuard(makeConfig({ allowActions: ["read_page"] }));
    const decision = guard.check(navCall("https://example.com/"), makeState());
    expect(decision.allow).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Explicit wildcard subdomains
// ---------------------------------------------------------------------------

describe("allowDomains wildcard", () => {
  it("plain entries do NOT match subdomains", () => {
    expect(hostAllowed("shop.example.com", ["example.com"])).toBe(false);
    expect(check(navCall("https://shop.example.com/"), makeState(), makeConfig()).allow).toBe(false);
  });

  it("`*.example.com` matches the apex and subdomains at any depth", () => {
    const cfg = makeConfig({ allowDomains: ["*.example.com"] });
    expect(check(navCall("https://example.com/"), makeState(), cfg).allow).toBe(true);
    expect(check(navCall("https://shop.example.com/x"), makeState(), cfg).allow).toBe(true);
    expect(check(navCall("https://a.b.example.com/"), makeState(), cfg).allow).toBe(true);
    expect(hostAllowed("SHOP.Example.com", ["*.example.com"])).toBe(true);
  });

  it("`*.example.com` does not match look-alike hosts", () => {
    const cfg = makeConfig({ allowDomains: ["*.example.com"] });
    expect(check(navCall("https://evilexample.com/"), makeState(), cfg).allow).toBe(false);
    expect(check(navCall("https://example.com.evil.net/"), makeState(), cfg).allow).toBe(false);
  });

  it("a bare `*` is not a wildcard", () => {
    expect(hostAllowed("example.com", ["*"])).toBe(false);
    expect(hostAllowed("example.com", ["*."])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Post-action location check
// ---------------------------------------------------------------------------

describe("checkLocation", () => {
  const cfg = { allowDomains: ["example.com", "*.docs.test"] };
  it("allows on-list http(s) locations (www-insensitive, wildcard)", () => {
    expect(checkLocation("https://www.example.com/a", cfg).allow).toBe(true);
    expect(checkLocation("http://api.docs.test/", cfg).allow).toBe(true);
  });
  it("denies an off-list location with a reason naming the host", () => {
    const d = checkLocation("https://evil.test/phish", cfg);
    expect(d.allow).toBe(false);
    if (!d.allow) expect(d.reason).toContain("evil.test");
  });
  it("treats about:blank and the browser error page as neutral", () => {
    expect(checkLocation("about:blank", cfg).allow).toBe(true);
    expect(checkLocation("chrome-error://chromewebdata/", cfg).allow).toBe(true);
  });
  it("denies other schemes and unparseable URLs", () => {
    expect(checkLocation("file:///etc/passwd", cfg).allow).toBe(false);
    expect(checkLocation("data:text/html,hi", cfg).allow).toBe(false);
    expect(checkLocation("not a url", cfg).allow).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Intent-based default action sets
// ---------------------------------------------------------------------------

describe("defaultAllowActions", () => {
  it("data and extract intents are read-only", () => {
    for (const intent of ["data", "extract"] as const) {
      const actions = defaultAllowActions(intent);
      expect(actions).toEqual([...READ_ONLY_ACTIONS]);
      for (const mutating of ["type", "click", "key", "solve_captcha"] as const) {
        expect(actions).not.toContain(mutating);
      }
    }
  });

  it("the read-only set still lets the agent look around and finish", () => {
    expect(READ_ONLY_ACTIONS).toEqual(["navigate", "read_page", "scroll", "screenshot", "finish"]);
  });

  it("interact keeps every action", () => {
    expect(defaultAllowActions("interact")).toEqual([...ALL_TOOL_TYPES]);
  });

  it("the guard refuses a click under the data-intent allowlist", () => {
    const cfg = makeConfig({ allowActions: defaultAllowActions("data") });
    const click: ToolCall = { id: "c", name: "click", input: { ref: "e1" } };
    const typeCall: ToolCall = { id: "t", name: "type", input: { ref: "e1", text: "x" } };
    expect(check(click, makeState(), cfg).allow).toBe(false);
    expect(check(typeCall, makeState(), cfg).allow).toBe(false);
    expect(check(readCall(), makeState(), cfg).allow).toBe(true);
  });
});

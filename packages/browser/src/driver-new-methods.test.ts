import { describe, it, expect, vi } from "vitest";
import { createDriver } from "./driver.js";
import type { DriverPage } from "@hypercrawl/core";

function fakePage(overrides: Partial<DriverPage> = {}): DriverPage {
  return {
    url: () => "https://example.com/",
    title: async () => "T",
    content: async () => "<html></html>",
    goto: async () => {},
    evaluate: vi.fn(async () => true as never),
    resolve: async () => null,
    ...overrides,
  } as unknown as DriverPage;
}

describe("PageDriver.select", () => {
  it("sets the value and reports success", async () => {
    const evaluate = vi.fn(async (_script: unknown) => true as never);
    const d = createDriver(fakePage({ evaluate }));
    const r = await d.select({ selector: "#country", value: "US" });
    expect(r.ok).toBe(true);
    expect(String(evaluate.mock.calls[0]![0])).toContain('({"selector":"#country","value":"US"})');
  });

  it("reports failure when the element is not found", async () => {
    const d = createDriver(fakePage({ evaluate: vi.fn(async () => false as never) }));
    const r = await d.select({ selector: "#missing", value: "US" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("#missing");
  });
});

describe("PageDriver.listTabs", () => {
  it("reports one tab for a fresh driver, marked active", async () => {
    const d = createDriver(fakePage());
    expect(await d.listTabs()).toEqual([
      { index: 0, url: "https://example.com/", active: true },
    ]);
  });
});

describe("PageDriver.closeTab", () => {
  it("refuses to close the last remaining tab", async () => {
    const d = createDriver(fakePage());
    const r = await d.closeTab({ index: 0 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("last remaining tab");
  });

  it("rejects an out-of-range index", async () => {
    const d = createDriver(fakePage());
    const r = await d.closeTab({ index: 7 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("no tab at index 7");
  });
});

describe("PageDriver.evaluate", () => {
  it("calls a function-shaped script with the argument inlined", async () => {
    // A string script is evaluated as an EXPRESSION, on Playwright and on
    // Puppeteer. Passing `(a) => a.x + 1` straight through evaluates to the
    // function itself, which is not serialisable, so the caller used to get
    // {ok: true} carrying nothing — a silent false success.
    const evaluate = vi.fn(async (_script: unknown) => 42 as never);
    const d = createDriver(fakePage({ evaluate }));
    const r = await d.evaluate({ script: "(a) => a.x + 1", arg: { x: 41 } });
    expect(r.ok).toBe(true);
    expect(r.text).toBe("42");
    const sent = String(evaluate.mock.calls[0]![0]);
    expect(sent).toBe('((a) => a.x + 1)({"x":41})');
  });

  it("leaves a plain expression alone", async () => {
    const evaluate = vi.fn(async (_script: unknown) => "Edit article" as never);
    const d = createDriver(fakePage({ evaluate }));
    const r = await d.evaluate({ script: "document.title" });
    expect(r.ok).toBe(true);
    expect(String(evaluate.mock.calls[0]![0])).toBe("document.title");
  });

  it("leaves an IIFE alone", async () => {
    const evaluate = vi.fn(async (_script: unknown) => ({ ok: true }) as never);
    const d = createDriver(fakePage({ evaluate }));
    await d.evaluate({ script: "(() => ({ok: true}))()" });
    expect(String(evaluate.mock.calls[0]![0])).toBe("(() => ({ok: true}))()");
  });

  it("handles a pathological script in linear time", async () => {
    // CodeQL on #224: the old pattern let `^\s*` and `\(\s*` each match the same run
    // of spaces, so an unclosed paren followed by many spaces made the engine retry
    // every split. `script` reaches here from an MCP client, which is uncontrolled
    // input by CodeQL's definition even though that client can already run script.
    const evaluate = vi.fn(async (_script: unknown) => null as never);
    const d = createDriver(fakePage({ evaluate }));
    const nasty = "(" + " ".repeat(60_000);
    const started = Date.now();
    await d.evaluate({ script: nasty });
    expect(Date.now() - started).toBeLessThan(1_000);
    // Not a function form (no closing paren, no arrow), so it passes through.
    expect(String(evaluate.mock.calls[0]![0])).toBe(nasty);
  });

  it("detects `async(x) => …` with no space before the parens", async () => {
    // `async\s+` required a space. `async(x) => x*2` is valid JS without one, so that
    // spelling fell through to the expression path, page.evaluate returned the function
    // object, and the caller got {ok:true, text:"null"} — the silent false success this
    // whole function exists to close, reproducing for one common spelling.
    // Found by Nebby reviewing #224.
    const evaluate = vi.fn(async (_script: unknown) => 84 as never);
    const d = createDriver(fakePage({ evaluate }));
    const r = await d.evaluate({ script: "async(x) => x*2", arg: { x: 42 } });
    expect(r.text).toBe("84");
    expect(String(evaluate.mock.calls[0]![0])).toBe('(async(x) => x*2)({"x":42})');
  });

  it("does not treat an identifier that merely starts with `async` as a function", async () => {
    // The other half of `async\s*`: it must not start matching plain expressions.
    for (const script of ["asyncResults", "asyncthing.value"]) {
      const evaluate = vi.fn(async (_script: unknown) => 1 as never);
      const d = createDriver(fakePage({ evaluate }));
      await d.evaluate({ script });
      expect(String(evaluate.mock.calls[0]![0])).toBe(script);
    }
  });

  it("still detects a function form behind leading whitespace", async () => {
    const evaluate = vi.fn(async (_script: unknown) => 7 as never);
    const d = createDriver(fakePage({ evaluate }));
    await d.evaluate({ script: "   (a) => a.n", arg: { n: 7 } });
    expect(String(evaluate.mock.calls[0]![0])).toBe('(   (a) => a.n)({"n":7})');
  });

  it("serialises a null result rather than dropping it", async () => {
    const evaluate = vi.fn(async () => undefined as never);
    const d = createDriver(fakePage({ evaluate }));
    const r = await d.evaluate({ script: "document.querySelector('#nope')" });
    expect(r.text).toBe("null");
  });
});

describe("PageDriver.download", () => {
  it("fetches in-page and reports the byte count", async () => {
    const evaluate = vi.fn(async () => ({ ok: true, bytes: 1234 }) as never);
    const d = createDriver(fakePage({ evaluate }));
    const r = await d.download({ url: "https://example.com/f.pdf", filename: "f.pdf" });
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("1234");
  });

  it("reports failure when the in-page fetch fails", async () => {
    const evaluate = vi.fn(async () => ({ ok: false, status: 404 }) as never);
    const d = createDriver(fakePage({ evaluate }));
    const r = await d.download({ url: "https://example.com/missing.pdf" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("404");
  });

  // Puppeteer (and Playwright for a string) evaluates a STRING script as an
  // expression and drops the arg. This fake does the same: it evaluates the string
  // in Node and returns undefined where a real page would fail to serialise a
  // function. Only the outside world (fetch) is stubbed.
  const expressionPage = () =>
    fakePage({
      evaluate: vi.fn(async (script: unknown) => {
        const value: unknown = await (0, eval)(String(script));
        return (typeof value === "function" ? undefined : value) as never;
      }),
    });

  it("runs the fetch on a backend that evaluates strings as expressions", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(429))));
    try {
      const r = await createDriver(expressionPage()).download({ url: "https://httpbin.org/json" });
      expect(r).toEqual({ ok: true, detail: "downloaded json (429 bytes)" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns a clear error, not a TypeError, when the page returns nothing", async () => {
    const d = createDriver(fakePage({ evaluate: vi.fn(async () => undefined as never) }));
    const r = await d.download({ url: "https://example.com/f.pdf" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("download failed");
  });
});

describe("PageDriver.select on an expression-evaluating backend", () => {
  it("applies the selection instead of reporting a missing element", async () => {
    const el = { value: "", dispatchEvent: vi.fn() };
    vi.stubGlobal("document", { querySelector: () => el });
    vi.stubGlobal("Event", class { constructor(public type: string) {} });
    try {
      const d = createDriver(
        fakePage({
          evaluate: vi.fn(async (script: unknown) => {
            const value: unknown = (0, eval)(String(script));
            return (typeof value === "function" ? undefined : value) as never;
          }),
        }),
      );
      const r = await d.select({ selector: "#country", value: "US" });
      expect(r.ok).toBe(true);
      expect(el.value).toBe("US");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

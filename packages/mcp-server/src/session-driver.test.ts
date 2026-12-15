import { describe, expect, it, vi } from "vitest";

const createActDriver = vi.fn((_page: unknown, _opts: unknown) => ({ paced: true }));
vi.mock("@hypercrawl/browser", async (orig) => ({ ...(await orig<object>()), createActDriver }));

const { sessionDriver } = await import("./session-driver.js");

// Session, apply and LinkedIn-profile browsers are driven through the human pacer
// (HYPERCRAWL_HUMANIZE, default light). Only an account-bound driver carries an account
// key, so daily caps and quiet hours apply to accounts and never to a generic agent session.
describe("sessionDriver", () => {
  it("builds the paced act driver with a per-session id and no account for a generic session", () => {
    const page = {};
    expect(sessionDriver(page as never)).toEqual({ paced: true });
    const opts = createActDriver.mock.calls.at(-1)![1] as { account?: string; session?: string };
    expect(opts.account).toBeUndefined();
    expect(typeof opts.session).toBe("string");
  });
  it("passes the account key for an account-bound driver", () => {
    sessionDriver({} as never, { account: "t1:linkedin" });
    expect((createActDriver.mock.calls.at(-1)![1] as { account?: string }).account).toBe("t1:linkedin");
  });
  it("marks a saved-session driver account-bound without an account key (no caps, but auto paces it careful)", () => {
    sessionDriver({} as never, { accountBound: true });
    const opts = createActDriver.mock.calls.at(-1)![1] as { account?: string; accountBound?: boolean };
    expect(opts.accountBound).toBe(true);
    expect(opts.account).toBeUndefined();
  });
  it("a generic session is not account-bound", () => {
    sessionDriver({} as never);
    expect((createActDriver.mock.calls.at(-1)![1] as { accountBound?: boolean }).accountBound).toBeFalsy();
  });
});

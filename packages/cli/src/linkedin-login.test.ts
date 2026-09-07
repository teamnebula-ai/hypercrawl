import { Readable } from "node:stream";
import { chromium } from "playwright";
import { describe, expect, it, vi } from "vitest";
import {
  classifyLinkedInLoginState,
  detectPasswordReset,
  runLinkedInLogin,
  wrapPlaywrightPage,
  type LinkedInLoginPage,
  type LinkedInPageSnapshot,
} from "./linkedin-login.js";

const ORG = "141324024";

it("uses visible labeled login fields when LinkedIn omits legacy identifiers", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<form onsubmit="event.preventDefault(); document.body.dataset.submitted='yes'">
      <div hidden><label>Email or phone<input id="username"></label>
      <label>Password<input id="password" type="password"></label>
      <button type="submit">Sign in</button></div>
      <label>Email or phone<input id="new-email"></label>
      <label>Password<input id="new-password" type="password"></label>
      <button type="submit">Sign in</button></form>`);
    const login = wrapPlaywrightPage(page);
    expect(await login.snapshot()).toMatchObject({ hasUsername: true, hasPassword: true });
    await login.submitCredentials("test@example.com", "fixture-password");
    expect(await page.locator("#new-email").inputValue()).toBe("test@example.com");
    expect(await page.locator("#new-password").inputValue()).toBe("fixture-password");
    expect(await page.locator("#username").inputValue()).toBe("");
    expect(await page.locator("body").getAttribute("data-submitted")).toBe("yes");
  } finally {
    await browser.close();
  }
});
const COMPANY = "Reddy2help";
const COMPOSER =
  "https://www.linkedin.com/company/141324024/admin/page-posts/published/" +
  "?share=true&shareActorType=ORGANIZATION&shareOrganizationActor=" +
  "urn%3Ali%3Afsd_company%3A141324024";

function readySnapshot(overrides: Partial<LinkedInPageSnapshot> = {}): LinkedInPageSnapshot {
  return {
    url: COMPOSER,
    title: "Reddy2help: Company Page Admin | LinkedIn",
    text: "Create post\nReddy2help Post to Anyone",
    hasUsername: false,
    hasPassword: false,
    hasVerificationCode: false,
    hasEditor: true,
    hasPostButton: true,
    hasCaptcha: false,
    hasIdentityChallenge: false,
    hasPasswordReset: false,
    ...overrides,
  };
}

function fakePage(snapshots: LinkedInPageSnapshot[]): {
  page: LinkedInLoginPage;
  credentials: string[][];
  codes: string[];
  close: ReturnType<typeof vi.fn>;
} {
  const queue = [...snapshots];
  const credentials: string[][] = [];
  const codes: string[] = [];
  const close = vi.fn(async () => {});
  return {
    page: {
      goto: vi.fn(async () => {}),
      snapshot: vi.fn(async () => queue.shift() ?? readySnapshot()),
      submitCredentials: vi.fn(async (username, password) => {
        credentials.push([username, password]);
      }),
      submitVerification: vi.fn(async (code) => {
        codes.push(code);
      }),
      wait: vi.fn(async () => {}),
      close,
    },
    credentials,
    codes,
    close,
  };
}

describe("classifyLinkedInLoginState", () => {
  it("does not mistake the login page's Forgot password link for a reset flow", () => {
    expect(
      detectPasswordReset("https://www.linkedin.com/login", "Sign in\nForgot password?"),
    ).toBe(false);
    expect(
      detectPasswordReset(
        "https://www.linkedin.com/checkpoint/rp/request-password-reset",
        "Reset your password",
      ),
    ).toBe(true);
  });

  it("accepts only the exact organization composer and actor", () => {
    expect(classifyLinkedInLoginState(readySnapshot(), ORG, COMPANY).state).toBe("ready");
    expect(
      classifyLinkedInLoginState(
        readySnapshot({
          url: COMPOSER.replace(ORG, "999"),
        }),
        ORG,
        COMPANY,
      ).state,
    ).toBe("unsafe");
    expect(
      classifyLinkedInLoginState(
        readySnapshot({ text: "Create post\nAnother Company Post to Anyone" }),
        ORG,
        COMPANY,
      ).state,
    ).toBe("unsafe");
  });

  it("rejects LinkedIn composer URLs outside the expected HTTPS origin", () => {
    const unsafeUrls = [
      COMPOSER.replace("https://", "http://"),
      COMPOSER.replace("https://", "ftp://"),
      COMPOSER.replace("www.linkedin.com", "member@www.linkedin.com"),
      COMPOSER.replace("www.linkedin.com", "www.linkedin.com:444"),
    ];

    for (const url of unsafeUrls) {
      expect(
        classifyLinkedInLoginState(readySnapshot({ url }), ORG, COMPANY).state,
      ).toBe("unsafe");
    }
  });

  it("requires the exact company composer path", () => {
    const url = COMPOSER.replace(
      `/company/${ORG}/admin/`,
      `/company/${ORG}/unexpected/admin/`,
    );

    expect(
      classifyLinkedInLoginState(readySnapshot({ url }), ORG, COMPANY).state,
    ).toBe("unsafe");
  });

  it("recognizes login and ordinary verification-code forms", () => {
    expect(
      classifyLinkedInLoginState(
        readySnapshot({
          url: "https://www.linkedin.com/login",
          title: "LinkedIn Login",
          text: "Sign in",
          hasUsername: true,
          hasPassword: true,
          hasEditor: false,
          hasPostButton: false,
        }),
        ORG,
        COMPANY,
      ).state,
    ).toBe("login");
    expect(
      classifyLinkedInLoginState(
        readySnapshot({
          url: "https://www.linkedin.com/checkpoint/challenge/verify",
          title: "Security verification",
          text: "Enter the code we sent",
          hasVerificationCode: true,
          hasEditor: false,
          hasPostButton: false,
        }),
        ORG,
        COMPANY,
      ).state,
    ).toBe("verification");
  });

  it("refuses CAPTCHA, identity, password-reset, and auth-wall states", () => {
    const unsafe = [
      readySnapshot({ hasCaptcha: true }),
      readySnapshot({ hasIdentityChallenge: true }),
      readySnapshot({ hasPasswordReset: true }),
      readySnapshot({ url: "https://www.linkedin.com/authwall" }),
    ];
    for (const snapshot of unsafe) {
      expect(classifyLinkedInLoginState(snapshot, ORG, COMPANY).state).toBe("unsafe");
    }
  });
});

describe("runLinkedInLogin", () => {
  it("uses an authenticated profile without reading credential input", async () => {
    const fp = fakePage([readySnapshot()]);
    const neverRead = new Readable({
      read() {
        throw new Error("credential input was read");
      },
    });
    const disconnect = vi.fn(async () => {});

    const result = await runLinkedInLogin(
      {
        organizationId: ORG,
        companyName: COMPANY,
        cdpUrl: "http://127.0.0.1:9224",
        credentialInput: neverRead,
      },
      { openPage: async () => ({ page: fp.page, disconnect }) },
    );

    expect(result.state).toBe("ready");
    expect(fp.credentials).toEqual([]);
    expect(fp.codes).toEqual([]);
    expect(fp.close).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("reads login and verification secrets from stdin and returns no secret data", async () => {
    const username = "admin@example.invalid";
    const password = "PASSWORD_SENTINEL";
    const code = "CODE_SENTINEL";
    const fp = fakePage([
      readySnapshot({
        url: "https://www.linkedin.com/login",
        title: "LinkedIn Login",
        text: "Sign in",
        hasUsername: true,
        hasPassword: true,
        hasEditor: false,
        hasPostButton: false,
      }),
      readySnapshot({
        url: "https://www.linkedin.com/checkpoint/challenge/verify",
        title: "Security verification",
        text: "Enter the code we sent",
        hasVerificationCode: true,
        hasEditor: false,
        hasPostButton: false,
      }),
      readySnapshot(),
    ]);
    const logs: string[] = [];

    const result = await runLinkedInLogin(
      {
        organizationId: ORG,
        companyName: COMPANY,
        cdpUrl: "http://127.0.0.1:9224",
        credentialInput: Readable.from(`${username}\n${password}\n${code}\n`),
      },
      {
        openPage: async () => ({ page: fp.page, disconnect: async () => {} }),
        log: (message) => logs.push(message),
      },
    );

    expect(fp.credentials).toEqual([[username, password]]);
    expect(fp.codes).toEqual([code]);
    const publicOutput = JSON.stringify({ result, logs });
    expect(publicOutput).not.toContain(username);
    expect(publicOutput).not.toContain(password);
    expect(publicOutput).not.toContain(code);
    expect(result).toEqual({
      state: "ready",
      organizationId: ORG,
      message: 'LinkedIn company composer verified for "Reddy2help".',
    });
  });

  it("refuses unsafe challenges and still closes the task tab", async () => {
    const fp = fakePage([
      readySnapshot({
        url: "https://www.linkedin.com/checkpoint/lg/login-submit",
        title: "Let's do a quick security check",
        text: "Verify your identity with a government ID",
        hasIdentityChallenge: true,
        hasEditor: false,
        hasPostButton: false,
      }),
    ]);
    const disconnect = vi.fn(async () => {});

    await expect(
      runLinkedInLogin(
        {
          organizationId: ORG,
          companyName: COMPANY,
          cdpUrl: "http://127.0.0.1:9224",
          credentialInput: Readable.from("unused\nsecrets\n"),
        },
        { openPage: async () => ({ page: fp.page, disconnect }) },
      ),
    ).rejects.toThrow(/identity verification/);
    expect(fp.credentials).toEqual([]);
    expect(fp.close).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
  });
});

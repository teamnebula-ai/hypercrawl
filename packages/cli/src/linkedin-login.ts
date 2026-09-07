import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import type { Readable } from "node:stream";
import { attachBrowser } from "@hypercrawl/core";
import type { Page } from "playwright";

export type LinkedInLoginState = "ready" | "login" | "verification" | "waiting" | "unsafe";

export interface LinkedInPageSnapshot {
  url: string;
  title: string;
  text: string;
  hasUsername: boolean;
  hasPassword: boolean;
  hasVerificationCode: boolean;
  hasEditor: boolean;
  hasPostButton: boolean;
  hasCaptcha: boolean;
  hasIdentityChallenge: boolean;
  hasPasswordReset: boolean;
}

export interface LinkedInLoginPage {
  goto(url: string): Promise<void>;
  snapshot(): Promise<LinkedInPageSnapshot>;
  submitCredentials(username: string, password: string): Promise<void>;
  submitVerification(code: string): Promise<void>;
  wait(ms: number): Promise<void>;
  close(): Promise<void>;
}

export interface LinkedInLoginInput {
  organizationId: string;
  companyName: string;
  cdpUrl?: string;
  credentialInput: NodeJS.ReadableStream;
}

export interface LinkedInLoginResult {
  state: "ready";
  organizationId: string;
  message: string;
}

export interface LinkedInLoginDeps {
  openPage?: (
    cdpUrl: string,
  ) => Promise<{ page: LinkedInLoginPage; disconnect: () => Promise<void> }>;
  log?: (message: string) => void;
  maxChecks?: number;
  waitMs?: number;
}

export function linkedInComposerUrl(organizationId: string): string {
  const actor = encodeURIComponent(`urn:li:fsd_company:${organizationId}`);
  return (
    `https://www.linkedin.com/company/${organizationId}/admin/page-posts/published/` +
    `?share=true&shareActorType=ORGANIZATION&shareOrganizationActor=${actor}`
  );
}

export function detectPasswordReset(url: string, text: string): boolean {
  return (
    /request-password-reset|checkpoint\/rp/i.test(url) ||
    /reset your password|create a new password/i.test(text)
  );
}

export function classifyLinkedInLoginState(
  snapshot: LinkedInPageSnapshot,
  organizationId: string,
  companyName: string,
): { state: LinkedInLoginState; detail: string } {
  let parsed: URL;
  try {
    parsed = new URL(snapshot.url);
  } catch {
    return { state: "unsafe", detail: "LinkedIn returned an invalid page URL" };
  }
  const onLinkedInOrigin =
    parsed.protocol === "https:" &&
    (parsed.hostname === "www.linkedin.com" || parsed.hostname === "linkedin.com") &&
    !parsed.username &&
    !parsed.password &&
    !parsed.port;
  if (!onLinkedInOrigin) {
    return { state: "unsafe", detail: "browser left the expected LinkedIn origin" };
  }

  if (snapshot.hasCaptcha || /captcha/i.test(snapshot.text)) {
    return { state: "unsafe", detail: "LinkedIn presented a CAPTCHA; complete it manually" };
  }
  if (snapshot.hasIdentityChallenge) {
    return {
      state: "unsafe",
      detail: "LinkedIn requires identity verification; complete it manually",
    };
  }
  if (snapshot.hasPasswordReset || /request-password-reset|checkpoint\/rp/i.test(parsed.pathname)) {
    return {
      state: "unsafe",
      detail: "LinkedIn requires a password reset; complete it manually",
    };
  }

  if (snapshot.hasUsername && snapshot.hasPassword) {
    return { state: "login", detail: "standard LinkedIn login form" };
  }
  if (snapshot.hasVerificationCode) {
    return { state: "verification", detail: "standard LinkedIn verification-code form" };
  }

  if (/authwall/i.test(parsed.pathname)) {
    return { state: "unsafe", detail: "LinkedIn returned an authentication wall" };
  }
  if (/checkpoint|challenge/i.test(parsed.pathname)) {
    return {
      state: "unsafe",
      detail: "LinkedIn presented an unfamiliar security challenge; complete it manually",
    };
  }

  const companyMatch = parsed.pathname.match(/\/company\/(\d+)\//);
  if (companyMatch && companyMatch[1] !== organizationId) {
    return { state: "unsafe", detail: "LinkedIn opened a different organization" };
  }

  const onAdminComposer =
    parsed.pathname === `/company/${organizationId}/admin/page-posts/published/` &&
    parsed.searchParams.get("share") === "true";
  if (onAdminComposer) {
    const company = companyName.toLowerCase();
    const correctTitle = snapshot.title.toLowerCase().includes(company);
    const correctActor = snapshot.text.includes(`${companyName} Post to Anyone`);
    if (correctTitle && correctActor && snapshot.hasEditor && snapshot.hasPostButton) {
      return { state: "ready", detail: "company composer verified" };
    }
    if (snapshot.hasEditor || snapshot.hasPostButton) {
      return { state: "unsafe", detail: "LinkedIn composer identity does not match" };
    }
    return { state: "waiting", detail: "company composer controls are loading" };
  }

  if (/\/login|\/uas\/login/i.test(parsed.pathname)) {
    return { state: "waiting", detail: "LinkedIn login controls are loading" };
  }
  return { state: "unsafe", detail: "LinkedIn did not open the required company composer" };
}

async function isVisible(page: Page, selector: string): Promise<boolean> {
  const locator = page.locator(selector).first();
  if ((await locator.count()) === 0) return false;
  return locator.isVisible().catch(() => false);
}

export function wrapPlaywrightPage(page: Page): LinkedInLoginPage {
  const username = page.locator("#username, input[name='session_key']")
    .or(page.getByLabel(/^Email or phone$/i)).filter({ visible: true }).first();
  const password = page.locator("#password, input[name='session_password']")
    .or(page.getByLabel(/^Password$/i)).filter({ visible: true }).first();
  return {
    async goto(url) {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90_000 }).catch(() => {});
    },
    async snapshot() {
      const text = await page.locator("body").innerText({ timeout: 10_000 }).catch(() => "");
      const postButton = page.getByRole("button", { name: /^Post$/ }).first();
      return {
        url: page.url(),
        title: await page.title().catch(() => ""),
        text,
        hasUsername: await username.isVisible().catch(() => false),
        hasPassword: await password.isVisible().catch(() => false),
        hasVerificationCode: await isVisible(
          page,
          "#input__email_verification_pin, input[name='pin'], input[inputmode='numeric']",
        ),
        hasEditor: await isVisible(
          page,
          "[contenteditable='true'][role='textbox'], div[role='textbox']",
        ),
        hasPostButton:
          (await postButton.count()) > 0 && (await postButton.isVisible().catch(() => false)),
        hasCaptcha: await isVisible(
          page,
          "iframe[src*='captcha'], [data-test-id*='captcha'], #captcha-internal",
        ),
        hasIdentityChallenge:
          (await isVisible(page, "input[type='file'], [data-test-id*='identity']")) ||
          /government id|identity verification|verify your identity/i.test(text),
        hasPasswordReset: detectPasswordReset(page.url(), text),
      };
    },
    async submitCredentials(usernameValue, passwordValue) {
      try {
        await username.fill(usernameValue);
        await password.fill(passwordValue);
        await page.getByRole("button", { name: /^Sign in$/i })
          .or(page.locator("button[type='submit']"))
          .filter({ visible: true }).first().click();
      } catch {
        throw new Error("LinkedIn credential submission failed before the next page loaded");
      }
    },
    async submitVerification(code) {
      try {
        await page
          .locator("#input__email_verification_pin, input[name='pin'], input[inputmode='numeric']")
          .first()
          .fill(code);
        const submit = page.getByRole("button", { name: /^(Submit|Verify|Continue)$/i }).first();
        if ((await submit.count()) > 0) await submit.click();
        else await page.locator("button[type='submit']").first().click();
      } catch {
        throw new Error("LinkedIn verification-code submission failed");
      }
    },
    wait: (ms) => page.waitForTimeout(ms),
    close: () => page.close(),
  };
}

async function openPlaywrightPage(
  cdpUrl: string,
): Promise<{ page: LinkedInLoginPage; disconnect: () => Promise<void> }> {
  const browser = await attachBrowser(cdpUrl);
  const context = browser.contexts()[0];
  if (!context) {
    await browser.close().catch(() => {});
    throw new Error("the attached browser has no default context; keep one blank tab open");
  }
  try {
    const page = await context.newPage();
    return {
      page: wrapPlaywrightPage(page),
      disconnect: () => browser.close(),
    };
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}

export async function runLinkedInLogin(
  input: LinkedInLoginInput,
  deps: LinkedInLoginDeps = {},
): Promise<LinkedInLoginResult> {
  if (!/^\d+$/.test(input.organizationId)) {
    throw new Error("LinkedIn organization id must contain digits only");
  }
  if (!input.companyName.trim()) throw new Error("LinkedIn company name is required");
  const cdpUrl = input.cdpUrl?.trim() || process.env.HYPERCRAWL_BROWSER_CDP?.trim();
  if (!cdpUrl) throw new Error("HYPERCRAWL_BROWSER_CDP is required for LinkedIn login");

  const opened = await (deps.openPage ?? openPlaywrightPage)(cdpUrl);
  const page = opened.page;
  const log = deps.log ?? console.error;
  let lines: ReadlineInterface | undefined;
  let iterator: AsyncIterator<string> | undefined;
  let submittedLogin = false;
  let submittedCode = false;

  const readSecretLine = async (label: string): Promise<string> => {
    if (!lines) {
      lines = createInterface({
        input: input.credentialInput as Readable,
        crlfDelay: Infinity,
        terminal: false,
      });
      iterator = lines[Symbol.asyncIterator]();
    }
    log(`${label} requested on stdin.`);
    const next = await iterator!.next();
    if (next.done || !next.value) throw new Error(`${label} is required on stdin`);
    return next.value;
  };

  try {
    await page.goto(linkedInComposerUrl(input.organizationId));
    const maxChecks = deps.maxChecks ?? 30;
    for (let attempt = 0; attempt < maxChecks; attempt += 1) {
      const snapshot = await page.snapshot();
      const classified = classifyLinkedInLoginState(
        snapshot,
        input.organizationId,
        input.companyName,
      );
      if (classified.state === "ready") {
        return {
          state: "ready",
          organizationId: input.organizationId,
          message: `LinkedIn company composer verified for "${input.companyName}".`,
        };
      }
      if (classified.state === "unsafe") throw new Error(classified.detail);
      if (classified.state === "login") {
        if (submittedLogin) throw new Error("LinkedIn returned to the login form after submission");
        const username = await readSecretLine("LinkedIn username");
        const password = await readSecretLine("LinkedIn password");
        await page.submitCredentials(username, password);
        submittedLogin = true;
      } else if (classified.state === "verification") {
        if (submittedCode) {
          throw new Error("LinkedIn requested another verification code; complete it manually");
        }
        const code = await readSecretLine("LinkedIn verification code");
        await page.submitVerification(code);
        submittedCode = true;
      }
      await page.wait(deps.waitMs ?? 1_000);
    }
    throw new Error("timed out waiting for the LinkedIn company composer");
  } finally {
    lines?.close();
    await page.close().catch(() => {});
    await opened.disconnect().catch(() => {});
  }
}

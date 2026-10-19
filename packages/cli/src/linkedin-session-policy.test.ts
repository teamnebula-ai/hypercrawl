import { describe, it, expect, vi } from "vitest";
import { authLoad, authSave, storeSessionCookies, pushSessionRemote, pullCookiesViaBridge } from "./session.js";
import { accountSave, verifyAccount, remoteAccountStore } from "./account.js";
import { resolveAuthedSession } from "./session-resolve.js";
import { readBrowserCookies } from "./browser-cookies.js";
import { cookiesSyncCmd } from "./commands.js";
import { pushSession } from "./secrets.js";

const linkedin = [{ name: "li_at", value: "fixture", domain: ".linkedin.com", path: "/" }];

describe("LinkedIn sessions remain in the current Chrome profile", () => {
  it.each(["linkedin.com", "WWW.LINKEDIN.COM", ".linkedin.com", "touch.linkedin.com"])("refuses %s before capture or either storage lookup", async domain => {
    const pullCookies = vi.fn();
    const getSession = vi.fn();
    const loadSecretSession = vi.fn();
    await expect(authSave({}, domain, { pullCookies })).rejects.toThrow(/Chrome|Collector/);
    await expect(authLoad({}, domain)).rejects.toThrow(/Chrome|Collector/);
    await expect(pullCookiesViaBridge({}, domain)).rejects.toThrow(/Chrome|Collector/);
    await expect(resolveAuthedSession({domain,tenantId:"local",hasDb:true,gcpProject:"fixture",getSession,loadSecretSession})).rejects.toThrow(/Chrome|Collector/);
    expect(pullCookies).not.toHaveBeenCalled();
    expect(getSession).not.toHaveBeenCalled();
    expect(loadSecretSession).not.toHaveBeenCalled();
  });
  it("refuses legacy browser extraction and secret push before touching the profile", async () => {
    await expect(readBrowserCookies("not-a-real-browser", "linkedin.com")).rejects.toThrow(/Chrome|Collector/);
    await expect(pushSession({}, "linkedin.com")).rejects.toThrow(/Chrome|Collector/);
  });
  it("blocks disguised imported state before persistence or remote transmission", async () => {
    const post = vi.fn();
    await expect(storeSessionCookies({}, "example.com", linkedin)).rejects.toThrow(/Chrome|Collector/);
    await expect(pushSessionRemote("https://example.com", "fixture", "example.com", linkedin, post)).rejects.toThrow(/Chrome|Collector/);
    await expect(remoteAccountStore("https://example.com", "fixture", post).put({tenantId:"local",platform:"x",label:"fixture",storageState:{cookies:linkedin,origins:[]}})).rejects.toThrow(/Chrome|Collector/);
    expect(post).not.toHaveBeenCalled();
  });
  it("blocks mislabeled legacy state before uploading a secret", async () => {
    const client = { createSecret: vi.fn(), addSecretVersion: vi.fn(), accessSecretVersion: vi.fn() };
    await expect(pushSession({HYPERCRAWL_GCP_PROJECT:"fixture"}, "example.com", {
      client, loadSession: async () => ({cookies:linkedin,origins:[]}),
    })).rejects.toThrow(/Chrome|Collector/);
    await expect(pushSession({HYPERCRAWL_GCP_PROJECT:"fixture"}, "example.com", {
      client, loadSession: async () => null, readFile: async () => JSON.stringify({cookies:linkedin,origins:[]}),
    })).rejects.toThrow(/Chrome|Collector/);
    expect(client.createSecret).not.toHaveBeenCalled(); expect(client.addSecretVersion).not.toHaveBeenCalled();
  });
  it("blocks cookie sync before capture and rejects disguised LinkedIn output", async () => {
    const pullCookies = vi.fn(async () => linkedin);
    await expect(cookiesSyncCmd({}, "linkedin.com", {pullCookies})).rejects.toThrow(/Chrome|Collector/);
    expect(pullCookies).not.toHaveBeenCalled();
    await expect(cookiesSyncCmd({}, "example.com", {pullCookies})).rejects.toThrow(/Chrome|Collector/);
  });
  it("blocks account enrollment and verification before the old session is read", async () => {
    const pullCookies = vi.fn(); const probe = vi.fn();
    await expect(accountSave({}, {platform:"linkedin",label:"fixture",pullCookies})).rejects.toThrow(/Chrome|Collector/);
    await expect(verifyAccount({}, {platform:"linkedin",label:"fixture",probe})).rejects.toThrow(/Chrome|Collector/);
    expect(pullCookies).not.toHaveBeenCalled(); expect(probe).not.toHaveBeenCalled();
  });
});

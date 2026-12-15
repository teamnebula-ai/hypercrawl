import { LINKEDIN_PROFILE_REQUIRED } from "@hypercrawl/core";
/**
 * Guided login: a person logs in to a platform in a real browser HyperCrawl runs,
 * and HyperCrawl saves the resulting session into the account pool.
 *
 * Why the browser runs here and not on the person's machine: the session is then
 * minted on the same sticky residential exit the pool will use for it, so the
 * platform never sees the login and the scraping arrive from different IPs, and
 * any verification step (code, captcha) happens in the same session.
 *
 * The person drives the browser through a live view at /live/<token>: a page
 * that polls screenshots and forwards clicks, typing and scrolls. The token is
 * the only credential, so it is 32 random bytes, valid for one login, and dies
 * when the login is saved, fails or times out. No Chrome Collector extension.
 */

import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Cookie } from "@hypercrawl/bridge";
import { accountBrowserIdentity, withDrivablePage, type BrowserIdentity } from "@hypercrawl/core";
import { assignAccountProxy, LoginAttemptLimiter, type PinnedAccount } from "./account-proxy.js";
import { LINKEDIN_PROFILE_DIR_ENV, LINKEDIN_PROFILE_LABEL, LinkedInVmProfiles, linkedInProfileRoot, type OpenedProfile } from "./linkedin-vm-profile.js";

/** Where each platform logs in, and the cookie that only exists once it has. */
export const LOGIN_TARGETS: Record<string, { url: string; cookie: string; domain: string }> = {
  x: { url: "https://x.com/i/flow/login", cookie: "auth_token", domain: "x.com" },
  linkedin: { url: "https://www.linkedin.com/login", cookie: "li_at", domain: "linkedin.com" },
  instagram: { url: "https://www.instagram.com/accounts/login/", cookie: "sessionid", domain: "instagram.com" },
  facebook: { url: "https://www.facebook.com/login", cookie: "c_user", domain: "facebook.com" },
  tiktok: { url: "https://www.tiktok.com/login", cookie: "sessionid", domain: "tiktok.com" },
};

const TTL_MS = 10 * 60_000;
const INSTAGRAM_TTL_MS = 30 * 60_000;
const MAX_ACTIVE = 2;
export const VIEWPORT = { width: 1280, height: 800 };

/** Safe metadata from the initial document; never read its body or credentials. */
interface LoginPageResponse {
  status(): number;
  headers?(): Record<string, string>;
}

export class LoginPageHttpError extends Error {
  constructor(readonly status: number, readonly retryAfterSec?: number) {
    super(`Login page returned HTTP ${status}`);
    this.name = "LoginPageHttpError";
  }
}

function checkLoginResponse(response: unknown, now: number): void {
  if (!response || typeof response !== "object" || !("status" in response) || typeof response.status !== "function") return;
  const document = response as LoginPageResponse;
  const status = document.status();
  if (status < 400) return;
  const headers = document.headers?.() ?? {};
  const raw = headers["retry-after"] ?? headers["Retry-After"];
  let retryAfterSec: number | undefined;
  if (raw !== undefined) {
    const value = raw.trim();
    const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - now) / 1000);
    if (Number.isSafeInteger(seconds) && seconds >= 0) retryAfterSec = seconds;
  }
  throw new LoginPageHttpError(status, retryAfterSec);
}

/** The few page operations the live view needs; Playwright and Puppeteer both fit. */
export interface LoginPage {
  goto(url: string): Promise<unknown>;
  screenshot(opts: { type: "jpeg"; quality: number }): Promise<Uint8Array>;
  mouse: { click(x: number, y: number): Promise<void> };
  keyboard: { type(text: string): Promise<void>; press(key: string): Promise<void> };
  evaluate(fn: (dy: number) => void, dy: number): Promise<unknown>;
}

export interface OpenedBrowser {
  page: LoginPage;
  /** Every cookie the browser holds, across domains. */
  cookies(): Promise<Cookie[]>;
  close(): Promise<void>;
  /** Persistent LinkedIn profiles only: add cookies to the profile (see linkedin-seed.ts). */
  addCookies?(cookies: Cookie[]): Promise<void>;
  /** Persistent LinkedIn profiles only: remove exactly these cookies again. */
  removeCookies?(cookies: Array<Pick<Cookie, "name" | "domain" | "path">>): Promise<void>;
}

export interface GuidedLoginDeps {
  /** Launch a visible browser through `proxyUrl`, presenting the account's identity. */
  open(proxyUrl: string | undefined, identity?: BrowserIdentity): Promise<OpenedBrowser>;
  /** Read for HYPERCRAWL_PROXY_HOME_GEO (the identity's geo when the account has none stored). */
  env?: Env;
  /** An org account's stored exit geo (proxy_geo), so its login matches its later reads. */
  accountGeo?(tenantId: string, accountId: string): Promise<Record<string, string> | null | undefined>;
  /** The account's one residential exit (see account-proxy.ts); undefined = none configured. */
  resolveProxy(account: { tenantId: string; platform: string; label: string }): Promise<string | undefined> | string | undefined;
  limiter?: LoginAttemptLimiter;
  /** Persist the captured cookies; receives the proxy the login used. */
  save(input: { tenantId: string; platform: string; label: string; cookies: Cookie[]; proxyUrl?: string; accountId?: string }): Promise<void>;
  /**
   * LinkedIn's login runs in the tenant's persistent server profile and its
   * cookies are never exported (see linkedin-vm-profile.ts). Absent = LinkedIn
   * guided login is off on this server.
   */
  linkedInProfile?: Pick<LinkedInVmProfiles, "open">;
  publicBaseUrl?: string;
  now?: () => number;
  token?: () => string;
  pollMs?: number;
}

type State = "waiting" | "saved" | "failed" | "expired";

interface Login {
  token: string;
  tenantId: string;
  platform: string;
  label: string;
  /** Set when the login fills one org-dedicated account (REST) instead of the pool. */
  accountId?: string;
  state: State;
  detail?: string;
  expiresAt: number;
  browser?: OpenedBrowser;
  /** Set for a LinkedIn login: the tenant's profile, closed (and unlocked) on finish. */
  profile?: OpenedProfile;
  timer?: ReturnType<typeof setInterval>;
}

export interface LoginStatus {
  loginId: string;
  accountId?: string;
  platform: string;
  label: string;
  state: State;
  detail?: string;
  expiresAt: string;
}

/** Cookies that belong to `host` (the host itself or a subdomain). */
function forHost(cookies: Cookie[], host: string): Cookie[] {
  return cookies.filter((c) => {
    const d = c.domain.replace(/^\./, "");
    return d === host || d.endsWith(`.${host}`);
  });
}

export class GuidedLoginStore {
  private readonly logins = new Map<string, Login>();
  private readonly now: () => number;
  private readonly limiter: LoginAttemptLimiter;

  constructor(private readonly deps: GuidedLoginDeps) {
    this.now = deps.now ?? Date.now;
    this.limiter = deps.limiter ?? new LoginAttemptLimiter();
  }

  /** `tenantId` is captured here because the save runs later, outside the request. */
  async start(input: { platform: string; label: string; tenantId: string; accountId?: string }): Promise<LoginStatus & { liveUrl: string }> {
    const lower = input.platform.toLowerCase();
    const platform = lower === "linkedin" ? "linkedin" : input.platform === "twitter" ? "x" : input.platform;
    if (platform === "linkedin" && (!this.deps.linkedInProfile || input.accountId)) {
      throw new Error(`LinkedIn guided login is not enabled on this server (${LINKEDIN_PROFILE_DIR_ENV} is unset). ${LINKEDIN_PROFILE_REQUIRED}`);
    }
    const target = LOGIN_TARGETS[platform];
    if (!target) throw new Error(`no guided login for '${input.platform}'; supported: ${Object.keys(LOGIN_TARGETS).join(", ")}`);
    if (!input.label.trim()) throw new Error("label is required");
    if ([...this.logins.values()].filter((l) => l.state === "waiting").length >= MAX_ACTIVE) {
      throw new Error(`${MAX_ACTIVE} logins are already open; finish or wait for one to expire`);
    }
    // Spend an attempt before launching anything: retrying an account fast is
    // exactly what makes a platform lock it.
    this.limiter.take(`${input.tenantId}:${platform}:${input.label}`, this.now());
    if (platform === "linkedin") return this.startProfileLogin({ ...input, platform });
    const proxyUrl = await this.deps.resolveProxy({ tenantId: input.tenantId, platform, label: input.label });
    if (!proxyUrl) throw new Error("no residential proxy is configured; refusing a social login from the server's own IP");
    const token = this.deps.token?.() ?? randomBytes(32).toString("base64url");
    const login: Login = {
      token, tenantId: input.tenantId, platform, label: input.label, state: "waiting", expiresAt: this.now() + (platform === "instagram" ? INSTAGRAM_TTL_MS : TTL_MS),
      ...(input.accountId ? { accountId: input.accountId } : {}),
    };
    this.logins.set(token, login);
    try {
      const geo = input.accountId && this.deps.accountGeo ? await this.deps.accountGeo(input.tenantId, input.accountId) : null;
      const identity = accountBrowserIdentity({
        tenantId: input.tenantId, platform, label: input.label, geo: geo ?? null, env: this.deps.env ?? process.env,
      });
      login.browser = await this.deps.open(proxyUrl, identity);
      checkLoginResponse(await login.browser.page.goto(target.url), this.now());
    } catch (err) {
      await this.finish(login, "failed", `could not open the login page: ${(err as Error).message}`);
      throw err;
    }
    login.timer = setInterval(() => void this.check(login, proxyUrl), this.deps.pollMs ?? 2000);
    login.timer.unref?.();
    const base = (this.deps.publicBaseUrl ?? "").replace(/\/$/, "");
    return { ...this.view(login), liveUrl: `${base}/live/${token}` };
  }

  /**
   * LinkedIn: open the tenant's own persistent profile (sticky exit, locked for
   * the whole login) and leave the session there. Nothing is saved to the pool.
   */
  private async startProfileLogin(input: { platform: string; label: string; tenantId: string }): Promise<LoginStatus & { liveUrl: string }> {
    const profile = await this.deps.linkedInProfile!.open(input.tenantId, { mode: "login", headless: false, wait: false });
    const token = this.deps.token?.() ?? randomBytes(32).toString("base64url");
    const login: Login = {
      token, tenantId: input.tenantId, platform: input.platform, label: input.label, state: "waiting",
      expiresAt: this.now() + TTL_MS, browser: profile.browser, profile,
    };
    this.logins.set(token, login);
    try {
      checkLoginResponse(await profile.browser.page.goto(LOGIN_TARGETS.linkedin!.url), this.now());
    } catch (err) {
      await this.finish(login, "failed", `could not open the login page: ${(err as Error).message}`);
      throw err;
    }
    login.timer = setInterval(() => void this.check(login, profile.proxyUrl), this.deps.pollMs ?? 2000);
    login.timer.unref?.();
    const base = (this.deps.publicBaseUrl ?? "").replace(/\/$/, "");
    return { ...this.view(login), liveUrl: `${base}/live/${token}` };
  }

  status(loginId: string): LoginStatus | undefined {
    const login = this.logins.get(loginId);
    if (login && login.state === "waiting" && this.now() > login.expiresAt) void this.finish(login, "expired");
    return login ? this.view(login) : undefined;
  }

  /** status(), but undefined unless `tenantId` started the login. */
  statusFor(loginId: string, tenantId: string): LoginStatus | undefined {
    return this.logins.get(loginId)?.tenantId === tenantId ? this.status(loginId) : undefined;
  }

  /** The open login behind a live-view token, or undefined (unknown, finished, expired). */
  live(token: string): Login | undefined {
    const login = this.logins.get(token);
    if (!login || login.state !== "waiting") return undefined;
    if (this.now() > login.expiresAt) {
      void this.finish(login, "expired");
      return undefined;
    }
    return login;
  }

  /** Save as soon as the platform's login cookie appears. Exposed for tests. */
  async check(login: Login, proxyUrl: string | undefined): Promise<void> {
    if (login.state !== "waiting" || !login.browser) return;
    if (this.now() > login.expiresAt) return this.finish(login, "expired");
    const target = LOGIN_TARGETS[login.platform]!;
    let cookies: Cookie[];
    try {
      cookies = forHost(await login.browser.cookies(), target.domain);
    } catch {
      return; // the page is mid-navigation; the next poll reads it
    }
    if (!cookies.some((c) => c.name === target.cookie && c.value)) return;
    login.state = "saved"; // claim before the await so a second poll cannot save twice
    if (login.profile) {
      // The session stays in the profile on disk; closing the browser flushes it.
      return this.finish(login, "saved", "signed in; the session stays in this server's LinkedIn profile for your tenant (no cookies were exported)");
    }
    try {
      await this.deps.save({
        tenantId: login.tenantId, platform: login.platform, label: login.label, cookies,
        ...(proxyUrl ? { proxyUrl } : {}), ...(login.accountId ? { accountId: login.accountId } : {}),
      });
      await this.finish(login, "saved", `${cookies.length} cookies saved to the ${login.platform} account pool`);
    } catch (err) {
      await this.finish(login, "failed", `logged in, but saving failed: ${(err as Error).message}`);
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.logins.values()].map((l) => (l.state === "waiting" ? this.finish(l, "expired") : undefined)));
  }

  private async finish(login: Login, state: State, detail?: string): Promise<void> {
    login.state = state;
    if (detail) login.detail = detail;
    if (login.timer) clearInterval(login.timer);
    const browser = login.browser;
    const profile = login.profile;
    login.browser = undefined;
    login.profile = undefined;
    if (profile) await profile.close();
    else await browser?.close().catch(() => {});
  }

  private view(login: Login): LoginStatus {
    return {
      loginId: login.token,
      ...(login.accountId ? { accountId: login.accountId } : {}),
      platform: login.platform,
      label: login.label,
      state: login.state,
      ...(login.detail ? { detail: login.detail } : {}),
      expiresAt: new Date(login.expiresAt).toISOString(),
    };
  }
}

const KEYS = new Set(["Enter", "Backspace", "Tab", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Delete"]);

function send(res: ServerResponse, status: number, type: string, body: string | Uint8Array): void {
  res.statusCode = status;
  res.setHeader("content-type", type);
  res.setHeader("cache-control", "no-store");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-frame-options", "DENY");
  res.end(body);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new Error("input too large");
  }
  return JSON.parse(raw || "{}");
}

/**
 * Serve /live/<token>[/frame|/input|/state]. Returns false for any other path so
 * the caller's router continues. An unknown or finished token is a 404, never a
 * hint about whether it once existed.
 */
export async function handleLiveRequest(store: GuidedLoginStore, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const match = /^\/live\/([A-Za-z0-9_-]{20,})(\/frame|\/input|\/state)?$/.exec((req.url ?? "").split("?")[0] ?? "");
  if (!match) return false;
  const [, token, action] = match;
  if (action === "/state") {
    const status = store.status(token!);
    send(res, status ? 200 : 404, "application/json", JSON.stringify(status ? { state: status.state, detail: status.detail } : { state: "gone" }));
    return true;
  }
  const login = store.live(token!);
  if (!login?.browser) {
    send(res, 404, "text/plain", "This login link has expired or already finished.");
    return true;
  }
  const page = login.browser.page;
  try {
    if (!action && req.method === "GET") {
      send(res, 200, "text/html; charset=utf-8", viewerHtml(login.platform));
    } else if (action === "/frame" && req.method === "GET") {
      send(res, 200, "image/jpeg", await page.screenshot({ type: "jpeg", quality: 60 }));
    } else if (action === "/input" && req.method === "POST") {
      const ev = (await readJson(req)) as { type?: string; x?: number; y?: number; text?: string; key?: string; dy?: number };
      if (ev.type === "click" && Number.isFinite(ev.x) && Number.isFinite(ev.y)) await page.mouse.click(ev.x!, ev.y!);
      else if (ev.type === "type" && typeof ev.text === "string" && ev.text.length <= 500) await page.keyboard.type(ev.text);
      else if (ev.type === "key" && typeof ev.key === "string" && KEYS.has(ev.key)) await page.keyboard.press(ev.key);
      else if (ev.type === "scroll" && Number.isFinite(ev.dy)) await page.evaluate((dy) => (globalThis as unknown as { scrollBy(x: number, y: number): void }).scrollBy(0, dy), ev.dy!);
      else return send(res, 400, "application/json", '{"error":"unsupported input"}'), true;
      send(res, 200, "application/json", '{"ok":true}');
    } else {
      send(res, 405, "text/plain", "method not allowed");
    }
  } catch (err) {
    send(res, 502, "application/json", JSON.stringify({ error: (err as Error).message.slice(0, 200) }));
  }
  return true;
}

/**
 * The live view. Typing goes through a real text box, not keystrokes on the image:
 * browsers only fire paste on editable elements, password managers only fill real
 * inputs, and phones only show a keyboard for one. Every input is sent in order
 * through one queue, because concurrent per-key requests arrive scrambled on a slow link.
 */
export function viewerHtml(platform: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>HyperCrawl login</title><style>
body{margin:0;font:14px system-ui,sans-serif;background:#111;color:#eee}
header,#bar{padding:10px 16px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
#s{color:#9cf} img{display:block;max-width:100%;cursor:pointer;margin:0 auto}
#t{flex:1;min-width:220px;padding:10px;font-size:16px;border-radius:6px;border:1px solid #555;background:#222;color:#eee}
button{padding:9px 14px;font-size:14px;border-radius:6px;border:1px solid #555;background:#333;color:#eee;cursor:pointer}
#send{background:#1d9bf0;border-color:#1d9bf0;color:#fff}
</style></head><body>
<header><b>Log in to ${platform}</b><span id="s">waiting for login…</span></header>
<div id="bar">
<span>Click a field below, then type here. Use Send to type only, or Enter to submit.</span>
<input id="t" autocomplete="on" autocapitalize="none" spellcheck="false" placeholder="Type or paste, then press Send">
<button id="send">Send</button><button data-k="Enter">Enter ⏎</button><button data-k="Tab">Tab</button><button data-k="Backspace">⌫</button>
<label><input type="checkbox" id="hide"> hide what I type</label>
</div>
<img id="v" width="${VIEWPORT.width}" height="${VIEWPORT.height}" alt="remote browser">
<script>
const base=location.pathname, v=document.getElementById('v'), s=document.getElementById('s'), t=document.getElementById('t');
let q=Promise.resolve(), ended=false, inputEpoch=0, frameTimer, stateTimer;
const unavailable='This login is unavailable or has expired. Start a new login from your account controls.';
const finish=message=>{if(ended)return;ended=true;clearInterval(frameTimer);clearInterval(stateTimer);s.textContent=message;t.value='';v.remove();document.getElementById('bar')?.remove()};
const terminal=r=>{if([401,403,404,410].includes(r.status)){finish(unavailable);return true}return false};
const post=b=>{const epoch=inputEpoch;q=q.then(async()=>{if(ended||epoch!==inputEpoch)return;const r=await fetch(base+'/input',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});if(terminal(r))return;if(!r.ok){inputEpoch++;s.textContent='Input was not confirmed. Check the page before sending again.';return}frame(true)}).catch(()=>{inputEpoch++;if(!ended)s.textContent='Connection lost. Check the page before sending again.'});return q};
let busy=false;function frame(now){if(ended||(busy&&!now))return;busy=true;const i=new Image();i.onload=()=>{v.src=i.src;busy=false};i.onerror=()=>busy=false;i.src=base+'/frame?'+Date.now()}
frameTimer=setInterval(frame,300);frame();
v.addEventListener('click',e=>{const r=v.getBoundingClientRect();post({type:'click',x:Math.round((e.clientX-r.left)*${VIEWPORT.width}/r.width),y:Math.round((e.clientY-r.top)*${VIEWPORT.height}/r.height)});t.focus()});
v.addEventListener('wheel',e=>{e.preventDefault();post({type:'scroll',dy:Math.round(e.deltaY)})},{passive:false});
const send=()=>{const text=t.value;if(!text)return;t.value='';for(let i=0;i<text.length;i+=400)post({type:'type',text:text.slice(i,i+400)})};
const sendKey=key=>{send();post({type:'key',key})};
document.getElementById('send').onclick=send;
t.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();if(!e.repeat)sendKey('Enter')}});
document.querySelectorAll('[data-k]').forEach(b=>b.onclick=()=>sendKey(b.dataset.k));
document.getElementById('hide').onchange=e=>{t.type=e.target.checked?'password':'text';t.focus()};
stateTimer=setInterval(async()=>{if(ended)return;try{const response=await fetch(base+'/state');if(terminal(response))return;if(!response.ok)return;const r=await response.json();if(r.state&&r.state!=='waiting')finish(r.state==='saved'?'Logged in and saved. You can close this tab.':(['expired','gone'].includes(r.state)?unavailable:(r.detail||'This login could not finish. Start a new login.')))}catch{}},2000);
</script></body></html>`;
}

type Env = Record<string, string | undefined>;
interface CdpCookie { name: string; value: string; domain: string; path: string; expires?: number; httpOnly?: boolean; secure?: boolean; sameSite?: string }

function toCookie(c: CdpCookie): Cookie {
  const sameSite = c.sameSite === "Lax" || c.sameSite === "Strict" || c.sameSite === "None" ? c.sameSite : "unspecified";
  return {
    name: c.name, value: c.value, domain: c.domain, path: c.path,
    ...(typeof c.expires === "number" && c.expires > 0 ? { expires: c.expires } : {}),
    httpOnly: Boolean(c.httpOnly), secure: Boolean(c.secure), sameSite,
  };
}

/**
 * A visible stealth browser on this host's display (the VM serves under
 * xvfb-run). Puppeteer-stealth, like the native providers, so the session is
 * minted by the same browser family that will later use it.
 */
export async function openLoginBrowser(proxyUrl: string | undefined, identity?: BrowserIdentity): Promise<OpenedBrowser> {
  const { page, close } = await withDrivablePage({
    ...(proxyUrl ? { proxy: proxyUrl } : {}), backend: "puppeteer", headless: false, viewport: VIEWPORT,
    // The live view maps clicks onto VIEWPORT; locale, timezone and device come from the identity.
    ...(identity ? { identity } : {}),
  });
  return { page: page as unknown as LoginPage, close, cookies: () => pageCookies(page) };
}

/** Every cookie in the page's browser (Puppeteer via CDP, or a Playwright context). */
export async function pageCookies(page: unknown): Promise<Cookie[]> {
  const p = page as {
    createCDPSession?: () => Promise<{ send(m: string): Promise<{ cookies: CdpCookie[] }>; detach(): Promise<void> }>;
    context?: () => { cookies(): Promise<CdpCookie[]> };
  };
  if (p.createCDPSession) {
    const cdp = await p.createCDPSession();
    try {
      return (await cdp.send("Network.getAllCookies")).cookies.map(toCookie);
    } finally {
      await cdp.detach().catch(() => {});
    }
  }
  if (p.context) return (await p.context().cookies()).map(toCookie);
  throw new Error("browser exposes no cookie API");
}

/** The production store: visible browser, sticky native proxy, public live links. */
export function createGuidedLoginStore(
  env: Env,
  save: GuidedLoginDeps["save"],
  listAccounts: (tenantId: string) => Promise<PinnedAccount[]>,
  accountGeo?: GuidedLoginDeps["accountGeo"],
): GuidedLoginStore {
  const linkedInProfile = createLinkedInVmProfiles(env);
  const publicBaseUrl = env.HYPERCRAWL_PUBLIC_URL?.trim() || (env.HYPERCRAWL_DOMAIN?.trim() ? `https://${env.HYPERCRAWL_DOMAIN.trim()}` : undefined);
  return new GuidedLoginStore({
    open: openLoginBrowser,
    env,
    ...(accountGeo ? { accountGeo } : {}),
    resolveProxy: async (account) => assignAccountProxy({ env, ...account, existing: await listAccounts(account.tenantId) }),
    save,
    ...(linkedInProfile ? { linkedInProfile } : {}),
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
  });
}

/**
 * The tenant's LinkedIn server profile, or undefined when
 * HYPERCRAWL_LINKEDIN_PROFILE_DIR is unset. The exit is the account-proxy
 * sticky exit for (tenant, linkedin, vm-profile), so it stays put while the
 * proxy settings do, and assignAccountProxy refuses when none is configured.
 * LinkedIn is never in the account pool, so there are no existing pins to weigh.
 *
 * One instance per root for the whole process: logins and reads must share
 * its per-tenant lock, because a profile directory is single-writer.
 */
const profilesByRoot = new Map<string, LinkedInVmProfiles>();
export function createLinkedInVmProfiles(env: Env): LinkedInVmProfiles | undefined {
  const root = linkedInProfileRoot(env);
  if (!root) return undefined;
  let profiles = profilesByRoot.get(root);
  if (!profiles) {
    profiles = new LinkedInVmProfiles({
      root,
      resolveExit: (tenantId) => assignAccountProxy({ env, tenantId, platform: "linkedin", label: LINKEDIN_PROFILE_LABEL, existing: [] }),
    });
    profilesByRoot.set(root, profiles);
  }
  return profiles;
}

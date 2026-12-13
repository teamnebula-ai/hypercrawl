/**
 * The hosted server's own LinkedIn browser profile, one per tenant: the first
 * user of the generic per-site profile store (site-profiles.ts).
 *
 * LinkedIn ends a session that shows up in a browser it has never seen, so
 * LinkedIn sessions live only in a browser that keeps its profile on disk. A
 * person signs in once, either through guided login or by saving their Chrome
 * login from the Collector (linkedin-seed.ts, which writes into this profile
 * and nowhere else), and later reads reopen that same profile with the same
 * user agent. To LinkedIn the server is one steady device, always on the same
 * residential exit.
 */

import type { OpenedBrowser } from "./guided-login.js";
import {
  absoluteDirEnv, digest, LINKEDIN_PROFILE_DIR_ENV, ProfileBusyError, SiteProfiles,
  type LaunchInput, type OpenedProfile, type ProfileKey, type SeedInput,
} from "./site-profiles.js";

export { LINKEDIN_PROFILE_DIR_ENV, launchProfileBrowser, type OpenedProfile } from "./site-profiles.js";

type Env = Record<string, string | undefined>;

/** The pool label the profile's sticky exit is derived from; one profile per tenant. */
export const LINKEDIN_PROFILE_LABEL = "vm-profile";

/** The configured LinkedIn profile root, or undefined when the hosted LinkedIn profile is off. */
export function linkedInProfileRoot(env: Env): string | undefined {
  return absoluteDirEnv(env, LINKEDIN_PROFILE_DIR_ENV);
}

/** Thrown when another login, save or read holds the tenant's profile. */
export const LinkedInProfileBusyError = ProfileBusyError;
const BUSY = "this tenant's LinkedIn profile is in use by another login or read; try again shortly";

export interface LinkedInProfileDeps {
  root: string;
  /** The tenant's sticky residential exit; throws when none is configured. */
  resolveExit(tenantId: string): Promise<string> | string;
  /** Launch the persistent browser. Defaults to a Playwright persistent context. */
  launch?(input: LaunchInput): Promise<OpenedBrowser>;
}

export class LinkedInVmProfiles {
  private readonly sites: SiteProfiles;

  constructor(private readonly deps: LinkedInProfileDeps) {
    this.sites = new SiteProfiles({
      root: deps.root,
      resolveExit: (key) => deps.resolveExit(key.tenantId),
      ...(deps.launch ? { launch: deps.launch } : {}),
      // The directory name predates the generic store; keeping it keeps every existing sign-in.
      dirName: (key) => `tenant-${digest(`linkedin:${key.tenantId}`).slice(0, 32)}`,
      messages: {
        notSignedIn: "this server has no LinkedIn sign-in for this tenant yet; press Save LinkedIn login in the Collector on linkedin.com, " +
          "or run LinkedIn guided login (hypercrawl_auth {action:\"login_start\", platform:\"linkedin\"})",
        exitChanged: "the residential exit for this tenant's LinkedIn profile changed since sign-in; save the LinkedIn login again " +
          "(or run LinkedIn guided login again) so LinkedIn sees one consistent location",
        busy: BUSY,
      },
    });
  }

  private key(tenantId: string): ProfileKey {
    if (!tenantId) throw new Error("a tenant is required for the LinkedIn profile");
    return { tenantId, domain: "linkedin.com", account: LINKEDIN_PROFILE_LABEL };
  }

  /** The tenant's profile directory. Hashed, so a tenant id cannot traverse paths. */
  dirFor(tenantId: string): string {
    return this.sites.dirFor(this.key(tenantId));
  }

  open(tenantId: string, opts: { mode: "login" | "read" | "seed"; headless: boolean; wait: boolean; waitMs?: number; userAgent?: string }): Promise<OpenedProfile> {
    return this.sites.open(this.key(tenantId), opts);
  }

  pinExit(tenantId: string, proxyUrl: string, userAgent?: string): Promise<void> {
    return this.sites.pinExit(this.key(tenantId), proxyUrl, userAgent);
  }

  seed(tenantId: string, input: SeedInput, opts?: { navTimeoutMs?: number }): Promise<void> {
    return this.sites.seed(this.key(tenantId), input, opts);
  }

  /** Lock a profile directory only when free (storage cleanup). */
  tryLock(dir: string): (() => void) | undefined {
    return this.sites.tryLock(dir);
  }
}

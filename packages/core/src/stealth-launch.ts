/**
 * How Chromium is launched, as far as detection goes.
 *
 * Wave 0 measured the Playwright default (chromium-headless-shell, the old headless
 * build) as the root of most headless tells: SwiftShader GPU in workers, HeadlessChrome
 * in worker UAs, outer == inner window, rtt 0. The full Chromium build in new headless
 * mode (Playwright channel "chromium") is the same browser a person runs, minus the
 * window. `navigator.webdriver` is made a native `false` with the Blink switch instead
 * of a JS getter (which detectors see as a non-native own property), and WebRTC is kept
 * off non-proxied UDP with Chrome's own policy switch instead of wrapping
 * RTCPeerConnection.
 */

import { existsSync } from "node:fs";

type Env = Record<string, string | undefined>;

/** Launch switches that replace JS patches with native browser behaviour. */
export const STEALTH_LAUNCH_ARGS: readonly string[] = [
  "--disable-blink-features=AutomationControlled",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
];

/**
 * Append the stealth launch switches (once) unless stealth is off. `userAgent` becomes
 * the browser-wide default UA: per-context overrides do not reach service workers, which
 * otherwise announce "HeadlessChrome" (measured on CreepJS's ServiceWorkerGlobalScope).
 */
export function withStealthLaunchArgs(args: readonly string[], stealth = true, userAgent?: string): string[] {
  if (!stealth) return [...args];
  const out = [...args];
  const wanted = userAgent ? [...STEALTH_LAUNCH_ARGS, `--user-agent=${userAgent}`] : STEALTH_LAUNCH_ARGS;
  for (const a of wanted) {
    const key = a.split("=")[0]!;
    if (!out.some((x) => x.split("=")[0] === key)) out.push(a);
  }
  return out;
}

/**
 * "new" (the default: full Chromium, new headless), "shell" (chromium-headless-shell), or
 * "auto" (opt-in: the shell for anonymous crawls, the full build for account and session
 * browsers). Live, auto saved only ~0.08 s per browser page (paired median, n=130).
 */
export function headlessMode(env: Env = process.env): "new" | "shell" | "auto" {
  const v = env.HYPERCRAWL_HEADLESS_MODE?.trim().toLowerCase();
  return v === "shell" ? "shell" : v === "auto" ? "auto" : "new";
}

/**
 * The Playwright launch `channel` for a headless launch: "chromium" (full build, new
 * headless) when that binary is installed and the operator has not asked for the shell;
 * undefined (Playwright's default headless shell) otherwise, and always for a headed run.
 */
export function chromiumChannel(
  headless: boolean,
  opts: { env?: Env; fullChromiumPath?: string | null; exists?: (p: string) => boolean; purpose?: "anonymous" | "session" } = {},
): "chromium" | undefined {
  if (!headless) return undefined;
  const mode = headlessMode(opts.env ?? process.env);
  if (mode === "shell") return undefined;
  if (mode === "auto" && (opts.purpose ?? "session") === "anonymous") return undefined;
  const path = opts.fullChromiumPath;
  if (!path) return undefined;
  return (opts.exists ?? existsSync)(path) ? "chromium" : undefined;
}

/**
 * Launch with the preferred channel, falling back to Playwright's default build when
 * that channel cannot start (binary missing or broken), so a host with only the
 * headless shell installed keeps working.
 */
export async function launchWithChannelFallback<B>(
  launch: (opts: { headless: boolean; args: string[]; channel?: string }) => Promise<B>,
  opts: { headless: boolean; args: string[]; channel?: string },
): Promise<B> {
  if (!opts.channel) return launch({ headless: opts.headless, args: opts.args });
  try {
    return await launch(opts);
  } catch {
    return launch({ headless: opts.headless, args: opts.args });
  }
}

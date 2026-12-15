/**
 * One gate every browser context passes through, so the per-tenant context quota
 * covers all of them: rendered fetches, interactive sessions, agent runs (DOM and
 * vision), apply runs and account browsers.
 *
 * The serving process installs the gate (quota.ts installBrowserContextQuota);
 * without one, every open is admitted. A gate returns the release function for
 * the slot it granted, or throws (QuotaExceededError) when the tenant is full.
 */

export const BROWSER_KINDS = ["render", "session", "agent", "apply", "account"] as const;
export type BrowserKind = (typeof BROWSER_KINDS)[number];

export type BrowserContextGate = (kind: BrowserKind, tenantId: string) => Promise<() => void>;

let gate: BrowserContextGate | undefined;

/** Install (or with undefined, remove) the process-wide gate. */
export function setBrowserContextGate(next: BrowserContextGate | undefined): void {
  gate = next;
}

/** Run `fn` holding one `kind` context slot for `tenantId`. */
export async function withBrowserContext<T>(kind: BrowserKind, tenantId: string, fn: () => Promise<T>): Promise<T> {
  if (!gate) return fn();
  const release = await gate(kind, tenantId);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Take one `kind` slot for `tenantId` and return its release (a no-op without a gate). */
export async function holdBrowserContext(kind: BrowserKind, tenantId: string): Promise<() => void> {
  return gate ? gate(kind, tenantId) : () => {};
}

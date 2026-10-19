export interface LinkedInSnapshot {
  url: string;
  title: string;
  html: string;
  text: string;
  authenticated: true;
  source: "chrome-profile";
}
export function linkedInReadUrl(raw: string, options?: { lenient?: boolean }): string;
export function snapshotLinkedInPage(): LinkedInSnapshot | { url: string; authenticated: false; authRequired: boolean };
export function createLinkedInReader(api: unknown, options?: { timeoutMs?: number; pollMs?: number }): {
  read(url: string, options?: { isConnected?: () => boolean }): Promise<LinkedInSnapshot>;
  cancel(): void;
};

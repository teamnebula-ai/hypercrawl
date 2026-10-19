// Types for linkedin-extract.js, which ships as plain JS so the extension loads unpacked.

export function isLinkedInListUrl(url: string): boolean;

export interface LinkedInRows {
  url: string;
  title: string;
  kind: "linkedin_sales_people" | "linkedin_sales_accounts" | "linkedin_sales_list" | "linkedin_people";
  rows: Array<Record<string, string>>;
}

export function extractLinkedInRows(opts?: {
  maxRows?: number; idleMs?: number; maxMs?: number; stepMs?: number;
}): Promise<LinkedInRows>;

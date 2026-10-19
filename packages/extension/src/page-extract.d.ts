// Types for page-extract.js, which ships as plain JS so the extension loads unpacked.

export type PageRow = Record<string, string>;
export interface PageRows { url: string; title: string; kind: string; rows: PageRow[] }

export function extractPageRows(): PageRows;

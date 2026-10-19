import { createHash } from "node:crypto";
import type { SerpResult } from "@hypercrawl/core";

/** Successful public SearXNG answers stay local and short-lived. */
export const SEARCH_CACHE_MAX_AGE_MS = 30_000;

export interface PublicSearchAnswer {
  query: string;
  provider: string;
  results: SerpResult[];
  topicRecovery?: { provider: "searxng"; addedCount: number };
}

/**
 * Keep cache keys opaque so tenant ids, queries, and provider configuration do
 * not appear in cache diagnostics or accidental string dumps.
 */
export function searchStateKey(
  tenant: string,
  query: string,
  provider: string | undefined,
  maxResults: number,
  context: string | undefined,
  configuration: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify([tenant, query, provider ?? "auto", maxResults, context ?? "", configuration]))
    .digest("hex");
}

interface Entry {
  json: string;
  bytes: number;
  createdAt: number;
  expiresAt: number;
}

/** A bounded process-local LRU. A hit never extends its expiry. */
export class PublicSearchCache {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;

  constructor(
    private readonly options: {
      maxEntries?: number;
      maxBytes?: number;
      maxEntryBytes?: number;
      maxAgeMs?: number;
      now?: () => number;
    } = {},
  ) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  delete(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.bytes -= entry.bytes;
    this.entries.delete(key);
  }

  get(key: string): { answer: PublicSearchAnswer; ageMs: number } | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const now = this.now();
    if (now >= entry.expiresAt) {
      this.delete(key);
      return undefined;
    }
    // Touch the entry only for LRU ordering. Its createdAt and expiry stay put.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return {
      answer: JSON.parse(entry.json) as PublicSearchAnswer,
      ageMs: Math.max(0, Math.floor(now - entry.createdAt)),
    };
  }

  put(key: string, answer: PublicSearchAnswer): boolean {
    const json = JSON.stringify(answer);
    const bytes = Buffer.byteLength(json) + Buffer.byteLength(key);
    const maxBytes = this.options.maxBytes ?? 8 * 1024 * 1024;
    const maxEntries = this.options.maxEntries ?? 256;
    const maxEntryBytes = this.options.maxEntryBytes ?? 64 * 1024;
    if (maxEntries <= 0 || bytes > maxEntryBytes || bytes > maxBytes) return false;

    this.delete(key);
    while (this.entries.size >= maxEntries || this.bytes + bytes > maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }

    const createdAt = this.now();
    this.entries.set(key, {
      json,
      bytes,
      createdAt,
      expiresAt: createdAt + (this.options.maxAgeMs ?? SEARCH_CACHE_MAX_AGE_MS),
    });
    this.bytes += bytes;
    return true;
  }
}

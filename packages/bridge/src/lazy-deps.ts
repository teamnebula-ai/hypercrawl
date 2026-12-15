/**
 * ws and cheerio, loaded on first use.
 *
 * The MCP server imports this package for its LinkedIn parsers, and most of its processes
 * never open a socket or parse LinkedIn HTML before their first request. Loading both
 * libraries up front costs ~120 modules at start-up, so they are required the first time
 * a socket or parser needs them.
 */
import { createRequire } from "node:module";
import type * as Cheerio from "cheerio";
import type * as Ws from "ws";

/** What require("ws") returns: the WebSocket class, carrying WebSocketServer. */
type WsModule = typeof Ws.default & Pick<typeof Ws, "WebSocketServer">;

// The literal require() calls keep a bundled (CommonJS) build bundling the libraries; the
// ESM sources have no require and resolve them from this file instead.
const requireHere = (id: string): unknown => createRequire(import.meta.url)(id);

let cheerioMod: typeof Cheerio | undefined;
let wsMod: WsModule | undefined;

/** The ws module (its default export: the WebSocket class carrying WebSocketServer). */
export function wsModule(): WsModule {
  wsMod ??= (typeof require === "function" ? require("ws") : requireHere("ws")) as WsModule;
  return wsMod;
}

export const cheerioLoad: typeof Cheerio.load = ((...args: Parameters<typeof Cheerio.load>) => {
  cheerioMod ??= (typeof require === "function" ? require("cheerio") : requireHere("cheerio")) as typeof Cheerio;
  return cheerioMod.load(...args);
}) as typeof Cheerio.load;

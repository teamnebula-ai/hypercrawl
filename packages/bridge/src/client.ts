import WebSocket from "ws";
import { nanoid } from "nanoid";
import { RequestSchema, ResponseSchema, type BridgeHandlers, type Request, type RequestBody } from "./protocol.js";

export interface BridgeClient {
  request<T = unknown>(req: RequestBody, timeoutMs?: number): Promise<T>;
  close(): Promise<void>;
}

export async function connectBridgeClient(url: string, handlers: BridgeHandlers = {}): Promise<BridgeClient> {
  const ws = new WebSocket(url);
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  function dispatchToHandlers(req: Request): void {
    void (async () => {
      try {
        let result: unknown;
        if (req.type === "ping") result = (await handlers.ping?.()) ?? { pong: true };
        else if (req.type === "cookies.pull") {
          if (!handlers.cookiesPull) throw new Error("no cookiesPull handler");
          result = await handlers.cookiesPull(req.domain);
        }
        ws.send(JSON.stringify({ id: req.id, ok: true, result }));
      } catch (err) {
        ws.send(JSON.stringify({ id: req.id, ok: false, error: (err as Error).message }));
      }
    })();
  }

  ws.on("message", (raw) => {
    const text = String(raw);
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return; }
    const reqParse = RequestSchema.safeParse(parsed);
    if (reqParse.success) { dispatchToHandlers(reqParse.data); return; }
    const resParse = ResponseSchema.safeParse(parsed);
    if (resParse.success) {
      const p = pending.get(resParse.data.id);
      if (!p) return;
      pending.delete(resParse.data.id);
      if (resParse.data.ok) p.resolve(resParse.data.result);
      else p.reject(new Error(resParse.data.error));
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (e) => reject(e));
  });

  return {
    request<T>(req: RequestBody, timeoutMs = 10_000): Promise<T> {
      const id = nanoid();
      const full = { id, ...req } as Request;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`bridge request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => { clearTimeout(timer); resolve(v as T); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        ws.send(JSON.stringify(full));
      });
    },
    close: () => new Promise<void>((resolve) => { ws.once("close", () => resolve()); ws.close(); }),
  };
}

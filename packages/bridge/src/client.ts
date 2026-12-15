import { wsModule } from "./lazy-deps.js";
import { nanoid } from "nanoid";
import { isBridgeTimeout, RequestSchema, ResponseSchema, type BridgeHandlers, type Request, type RequestBody } from "./protocol.js";

export interface BridgeClient {
  request<T = unknown>(req: RequestBody, timeoutMs?: number): Promise<T>;
  close(): Promise<void>;
}

export interface BridgeClientOptions {
  /** Pairing token sent as `Authorization: Bearer`. Default HYPERCRAWL_BRIDGE_TOKEN. */
  token?: string;
  /** Origin header to send (e.g. a chrome-extension:// origin in tests). Default none. */
  origin?: string;
}

export async function connectBridgeClient(url: string, handlers: BridgeHandlers = {}, opts: BridgeClientOptions = {}): Promise<BridgeClient> {
  const token = (opts.token ?? process.env.HYPERCRAWL_BRIDGE_TOKEN ?? "").trim();
  const ws = new (wsModule())(url, {
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    ...(opts.origin ? { origin: opts.origin } : {}),
  });
  let closing = false;
  let stopped: Promise<void> | undefined;
  const active = new Set<Promise<void>>();
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  function rejectPending(error: Error): void {
    for (const [id, call] of pending) { pending.delete(id); call.reject(error); }
  }
  const closed = new Promise<void>((resolve) => ws.once("close", () => {
    closing = true; rejectPending(new Error("bridge_unavailable: client disconnected")); resolve();
  }));
  ws.on("error", rejectPending);

  function reply(frame: unknown): void {
    if (closing || ws.readyState !== ws.OPEN) return;
    const encoded = JSON.stringify(frame);
    try { ws.send(encoded, (error) => { if (error) { rejectPending(error); ws.terminate(); } }); }
    catch (error) { rejectPending(error as Error); ws.terminate(); }
  }

  function dispatchToHandlers(req: Request): void {
    const task = (async () => {
      try {
        let result: unknown;
        if (req.type === "ping") result = (await handlers.ping?.()) ?? { pong: true };
        else if (req.type === "cookies.pull") {
          if (!handlers.cookiesPull) throw new Error("no cookiesPull handler");
          result = await handlers.cookiesPull(req.domain);
        } else if (req.type === "page.read") {
          if (!handlers.pageRead) throw new Error("no pageRead handler");
          result = await handlers.pageRead(req.url);
        }
        reply({ id: req.id, ok: true, result });
      } catch (err) {
        reply({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    active.add(task);
    void task.then(() => active.delete(task), () => active.delete(task));
  }

  ws.on("message", (raw) => {
    if (closing) return;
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
      if (!isBridgeTimeout(timeoutMs)) return Promise.reject(new RangeError("bridge timeout must be a positive safe integer <= 2147483647"));
      if (closing || ws.readyState !== ws.OPEN) return Promise.reject(new Error("bridge_unavailable: client closed"));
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
        const failed = (error?: Error) => {
          if (!error) return;
          const call = pending.get(id);
          if (call) { pending.delete(id); call.reject(error); rejectPending(error); ws.terminate(); }
        };
        try { ws.send(JSON.stringify(full), failed); } catch (error) { failed(error as Error); }
      });
    },
    close: () => {
      if (stopped) return stopped;
      closing = true;
      rejectPending(new Error("bridge_unavailable: client closed"));
      if (ws.readyState === ws.OPEN) ws.close();
      stopped = (async () => { await closed; await Promise.allSettled([...active]); })();
      return stopped;
    },
  };
}

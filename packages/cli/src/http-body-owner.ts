import type { IncomingMessage } from "node:http";

export class HttpBodyError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** Own body collection so shutdown can release stalled, incomplete uploads. */
export class HttpBodyOwner {
  private closing = false;
  private readonly pending = new Map<IncomingMessage, (error: HttpBodyError) => void>();
  private readonly discarded = new Set<IncomingMessage>();
  constructor(private readonly maxBytes = 1_048_576) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
      throw new Error("HTTP body limit must be a positive safe integer");
  }

  read(req: IncomingMessage): Promise<string> {
    if (this.closing) return Promise.reject(new HttpBodyError(503, "HyperCrawl is shutting down"));
    if (req.destroyed || req.aborted || req.readableEnded)
      return Promise.reject(new HttpBodyError(400, "Request body is unavailable"));
    if (this.pending.has(req)) return Promise.reject(new HttpBodyError(400, "Request body is already being read"));
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let bytes = 0, settled = false;
      const finish = (error?: HttpBodyError): void => {
        if (settled) return;
        settled = true;
        this.pending.delete(req);
        req.removeListener("data", data); req.removeListener("end", end);
        req.removeListener("aborted", aborted); req.removeListener("error", failed);
        req.removeListener("close", closed);
        if (error) { chunks.length = 0; reject(error); }
        else resolve(Buffer.concat(chunks).toString("utf8"));
      };
      const data = (chunk: Buffer | string): void => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > this.maxBytes) {
          finish(new HttpBodyError(413, "Request body too large"));
          // A rejected upload can still hold its socket open while discarding.
          this.discarded.add(req);
          const release = (): void => {
            this.discarded.delete(req);
            req.removeListener("end", release); req.removeListener("close", release);
            req.removeListener("error", release);
          };
          req.once("end", release); req.once("close", release); req.once("error", release);
          req.resume();
        } else chunks.push(buffer);
      };
      const end = (): void => finish();
      const aborted = (): void => finish(new HttpBodyError(400, "Request body aborted"));
      const failed = (): void => finish(new HttpBodyError(400, "Request body failed"));
      const closed = (): void => finish(new HttpBodyError(400, "Request closed before body ended"));
      this.pending.set(req, finish);
      req.on("data", data); req.once("end", end); req.once("aborted", aborted);
      req.once("error", failed); req.once("close", closed);
    });
  }

  stop(): void {
    if (this.closing) return;
    this.closing = true;
    for (const [req, reject] of this.pending) {
      reject(new HttpBodyError(503, "HyperCrawl is shutting down"));
      req.destroy();
    }
    for (const req of this.discarded) req.destroy();
    this.discarded.clear();
  }
}

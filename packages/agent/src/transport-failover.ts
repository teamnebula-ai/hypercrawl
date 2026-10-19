/** Latch onto fallback after a primary failure for the lifetime of this transport. */
type Transport = (params: unknown) => Promise<unknown>;
export interface TransportFailoverOptions {
  primary: Transport;
  fallback: Transport;
  onFailover?: (error: unknown) => void;
}

export function createLatchedTransport({ primary, fallback, onFailover }: TransportFailoverOptions): Transport {
  let primaryDown = false;
  return async (params) => {
    if (primaryDown) return fallback(params);
    try {
      return await primary(params);
    } catch (primaryError) {
      primaryDown = true;
      // Diagnostics must not prevent the fallback attempt.
      try { onFailover?.(primaryError); } catch { /* preserve transport behavior */ }
      try {
        return await fallback(params);
      } catch {
        throw primaryError;
      }
    }
  };
}

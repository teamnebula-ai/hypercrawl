import type { EventEmitter } from "node:events";

type Cleanup = () => void | Promise<void>;

/** One serving process owns admission, active work and resource teardown. */
export class ServeLifetime {
  private closing = false;
  private stopped: Promise<void> | undefined;
  private readonly active = new Set<Promise<unknown>>();
  private readonly stops: Cleanup[] = [];
  private readonly releases: Cleanup[] = [];

  onStop(cleanup: Cleanup): void {
    if (this.closing) throw new Error("Cannot register resources during shutdown");
    this.stops.push(cleanup);
  }
  afterDrain(cleanup: Cleanup): void {
    if (this.closing) throw new Error("Cannot register resources during shutdown");
    this.releases.push(cleanup);
  }
  run<T>(work: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error("HyperCrawl is shutting down"));
    const task = Promise.resolve().then(work);
    this.active.add(task);
    void task.then(() => this.active.delete(task), () => this.active.delete(task));
    return task;
  }
  stopAndWait(): Promise<void> {
    if (this.stopped) return this.stopped;
    this.closing = true;
    const errors: unknown[] = [];
    const invoke = async (cleanup: Cleanup): Promise<void> => {
      try { await cleanup(); } catch (error) { errors.push(error); }
    };
    // Initiate all admission fences before awaiting any one of them.
    this.stopped = Promise.resolve().then(async () => {
      const stops = this.stops.map(invoke);
      await Promise.allSettled([...stops, ...this.active]);
      for (const release of this.releases) await invoke(release);
      if (errors.length) throw new AggregateError(errors, "HyperCrawl process shutdown failed");
    });
    return this.stopped;
  }
}

/** Keep signal handlers attached through drain so repeated signals reuse it. */
export function installServeShutdown(
  owner: ServeLifetime,
  signals: EventEmitter,
  input: (EventEmitter & { readableEnded?: boolean }) | undefined,
  onError: (error: unknown) => void,
): void {
  let requested = false;
  const detach = (): void => {
    signals.removeListener("SIGINT", stop); signals.removeListener("SIGTERM", stop);
    input?.removeListener("end", stop); input?.removeListener("error", inputError);
  };
  const stop = (): void => {
    if (requested) return;
    requested = true;
    void owner.stopAndWait().catch(onError).finally(detach);
  };
  const inputError = (error: unknown): void => { onError(error); stop(); };
  owner.afterDrain(detach);
  signals.on("SIGINT", stop); signals.on("SIGTERM", stop);
  input?.on("end", stop); input?.on("error", inputError);
  if (input?.readableEnded) stop();
}

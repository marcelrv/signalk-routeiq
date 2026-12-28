/**
 * Keeps the replacement of a routing database apart from route calculations.
 * Routes run side by side; a replacement starts only when none is running, and
 * routes asked for while it runs wait until it has finished.
 */

export class RoutesBusyError extends Error {
  constructor(waitedMs: number) {
    super(
      `route calculations kept running for ${Math.round(waitedMs / 60000)} minutes`,
    );
    this.name = "RoutesBusyError";
  }
}

export class RouteGate {
  private active = 0;
  private replacing: Promise<void> | null = null;
  /** Replacements waiting for the last route to end. */
  private readonly idle = new Set<() => void>();

  /** Count one route calculation; call the result when it has ended. */
  async enter(): Promise<() => void> {
    while (this.replacing) await this.replacing;
    this.active++;
    return once(() => {
      this.active--;
      for (const wake of [...this.idle]) wake();
    });
  }

  /**
   * Wait until no route is running and hold new ones back; call the result
   * when the replacement is done. The check and the closing of the gate happen
   * in one synchronous step, so no route can start in between.
   */
  replace(signal: AbortSignal, maxWaitMs: number): Promise<() => void> {
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const done = () => {
        clearTimeout(timer);
        this.idle.delete(attempt);
        signal.removeEventListener("abort", abort);
      };
      const abort = () => {
        done();
        reject(signal.reason);
      };
      const attempt = () => {
        if (this.active > 0 || this.replacing) return;
        done();
        let open!: () => void;
        this.replacing = new Promise<void>((r) => (open = r));
        resolve(
          once(() => {
            this.replacing = null;
            open();
            for (const wake of [...this.idle]) wake();
          }),
        );
      };
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener("abort", abort);
      this.idle.add(attempt);
      timer = setTimeout(() => {
        done();
        reject(new RoutesBusyError(maxWaitMs));
      }, maxWaitMs);
      timer.unref?.();
      attempt();
    });
  }
}

function once(fn: () => void): () => void {
  let called = false;
  return () => {
    if (called) return;
    called = true;
    fn();
  };
}

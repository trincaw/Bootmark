export interface SyncLockOptions {
  lockName?: string;
  timeoutMs?: number;
}

/**
 * Coordinates mutually exclusive sync execution within an extension context,
 * using `navigator.locks` when available and an in-process queue fallback.
 */
export class SyncLock {
  private readonly lockName: string;
  private readonly timeoutMs: number;
  private inProcessHeld = false;

  constructor(options?: SyncLockOptions) {
    this.lockName = options?.lockName ?? 'bootmark-sync-lock';
    this.timeoutMs = options?.timeoutMs ?? 15_000;
  }

  async withLock<T>(fn: () => Promise<T>): Promise<{ acquired: true; value: T } | { acquired: false }> {
    if (typeof navigator !== 'undefined' && navigator.locks?.request) {
      let acquired = false;
      let result: T | undefined;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        await navigator.locks.request(
          this.lockName,
          { mode: 'exclusive', signal: controller.signal },
          async () => {
            clearTimeout(timer);
            acquired = true;
            result = await fn();
          }
        );
        return { acquired: true, value: result as T };
      } catch (err) {
        clearTimeout(timer);
        if (!acquired && err instanceof DOMException && err.name === 'AbortError') {
          return { acquired: false };
        }
        throw err;
      }
    }

    // Fallback for Node/test environments without navigator.locks
    const deadline = Date.now() + this.timeoutMs;
    while (this.inProcessHeld) {
      if (Date.now() >= deadline) {
        return { acquired: false };
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    this.inProcessHeld = true;
    try {
      const value = await fn();
      return { acquired: true, value };
    } finally {
      this.inProcessHeld = false;
    }
  }
}

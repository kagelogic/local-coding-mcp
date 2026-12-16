/**
 * Deadlock-free per-key async mutex.
 * - Multi-key locks are always acquired in lexicographic order to avoid deadlocks.
 * - Entry map entries are deleted automatically once the queue drains to avoid memory leaks.
 */
export class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();

  private async acquireOne(key: string): Promise<() => void> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.tails.set(key, tail);

    await prev;

    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    };
  }

  async runExclusive<T>(keys: string | readonly string[], fn: () => Promise<T>): Promise<T> {
    const normalized = Array.isArray(keys) ? keys : [keys];
    const sortedUnique = Array.from(new Set(normalized)).sort();
    const releases: Array<() => void> = [];

    try {
      for (const key of sortedUnique) {
        releases.push(await this.acquireOne(key));
      }
      return await fn();
    } finally {
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]?.();
      }
    }
  }
}

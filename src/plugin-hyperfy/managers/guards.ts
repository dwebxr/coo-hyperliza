
/**
 * Counts the chat and voice turns in progress and remembers when the last one ended (it excludes
 * nothing). The behavior manager skips its tick while one runs. A turn is in progress until it
 * settles or is cancelled: what a cancelled turn still waits for may never answer.
 */

export class AgentActivityLock {
    private count = 0;
    private lastExitAt = Number.NEGATIVE_INFINITY;

    constructor(private readonly now: () => number = Date.now) {}

    isActive(): boolean {
      return this.count > 0;
    }

    /** When message activity last ended: now while it is in progress, -Infinity if there was none. */
    lastActivityAt(): number {
      return this.isActive() ? this.now() : this.lastExitAt;
    }

    enter() {
      this.count++;
    }

    exit() {
      this.count = Math.max(0, this.count - 1);
      this.lastExitAt = this.now();
    }

    /** Runs `fn` and counts it until it settles or `signal` (its turn's) fires, whichever is first. */
    async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      if (signal?.aborted) return fn();
      let counted = true;
      const leave = () => {
        if (!counted) return;
        counted = false;
        signal?.removeEventListener('abort', leave);
        this.exit();
      };
      this.enter();
      signal?.addEventListener('abort', leave);
      try {
        return await fn();
      } finally {
        leave();
      }
    }
  }



export const agentActivityLock = new AgentActivityLock();

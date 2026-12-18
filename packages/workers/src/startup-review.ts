import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export interface CoordinatorStartupReview {
  /** Absolute ISO UTC timestamp with milliseconds, at most one hour away. */
  until: string;
  /** Read the independently authorized checkpoint for this boot's owner. Never echo a log value. */
  readRelease(signal: AbortSignal): Promise<string | undefined>;
}

export class StartupReview {
  readonly boot = randomUUID();
  private checkpoint?: string;
  private blocked = false;
  private items = 0;
  private bytes = 0;
  private readonly expires: number;
  private readonly budget: number;
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly policy: CoordinatorStartupReview, private readonly startup: AbortController) {
    this.expires = Date.parse(policy.until);
    const remaining = this.expires - Date.now();
    if (!Number.isFinite(remaining) || new Date(this.expires).toISOString() !== policy.until || remaining <= 0 || remaining > 3_600_000) {
      throw new Error("Startup review requires a future ISO UTC deadline within one hour.");
    }
    this.budget = performance.now() + remaining;
    this.timer = setTimeout(() => startup.abort(new Error("Startup review expired.")), remaining);
  }

  [Symbol.dispose]() { clearTimeout(this.timer); }

  // Invalidate on entry, before reading a body, verifying a signature or taking a lock.
  invalidate() { this.checkpoint = undefined; }

  observe(input: object) {
    this.bytes += Buffer.byteLength(JSON.stringify(input));
    if (++this.items > 2048 || this.bytes > 16 * 1024 * 1024) {
      const error = new Error("Startup review admission limit exceeded.");
      this.startup.abort(error);
      throw error;
    }
  }

  // Keep receiving while the owner prepares a fresh review. No release on this boot.
  block(reason: string) {
    this.invalidate();
    if (this.blocked) return;
    this.blocked = true;
    console.error(`DISPATCH_STARTUP_BLOCKED ${reason}`);
  }

  private checkTime() {
    this.startup.signal.throwIfAborted();
    if (Date.now() >= this.expires || performance.now() >= this.budget) throw new Error("Startup review expired.");
  }

  async wait(settled: () => boolean, confirmed: (boot: string) => Promise<boolean>) {
    const { signal } = this.startup;
    for (;;) {
      this.checkTime();
      if (!this.blocked && settled()) {
        if (!this.checkpoint) {
          this.checkpoint = randomUUID();
          console.log(`DISPATCH_STARTUP_REVIEW ${JSON.stringify({ checkpoint: this.checkpoint,
            until: this.policy.until, items: this.items, bytes: this.bytes })}`);
        }
        const candidate = this.checkpoint;
        try {
          const release = await this.policy.readRelease(signal);
          if (release === candidate && this.checkpoint === candidate && await confirmed(this.boot) &&
              this.checkpoint === candidate && settled()) return candidate;
        } catch {
          signal.throwIfAborted();
          this.block("release verification");
        }
      }
      await delay(5_000, undefined, { signal }).catch(error => { throw signal.reason ?? error; });
    }
  }

  commit(candidate: string) {
    this.checkTime();
    if (candidate !== this.checkpoint || this.blocked) throw new Error("Startup review changed before release.");
    clearTimeout(this.timer);
  }
}

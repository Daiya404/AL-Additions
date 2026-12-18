import { createAbortError, raceWithSignal, safe, sleep, store } from './helpers';

/** Options for `RateLimiter.acquire`. */
export interface AcquireOptions {
  /** Precondition checked on entry and on every sleep wake slice; throwing cancels this waiter. */
  check?: () => void;
  /** Abort signal that immediately rejects this caller without stalling queued peers. */
  signal?: AbortSignal;
}

/** Configuration for `RateLimiter`. Rate units are tokens (requests) per minute. */
export interface RateLimiterOptions {
  /** Initial refill rate in tokens per minute. */
  rate: number;
  /** Lower bound for `rate` (tokens/min). Defaults to `1`. */
  min?: number;
  /** Upper bound for `rate` (tokens/min). Defaults to `rate`. */
  max?: number;
  /** Maximum token bucket capacity (must be >= 1). Defaults to `1`. */
  burst?: number;
  /** When true, `success()` scales rate up and `limit()` halves rate (AIMD). */
  adaptive?: boolean;
  /** When true, `limit(ms)` multiplies cooldown duration by `0.9..1.2` to desynchronize retries. */
  jitter?: boolean;
  /** Optional `GM_*` storage key used to share cooldown timestamps across browser tabs. */
  persistKey?: string | null;
}

/**
 * Token-bucket rate limiter with FIFO waiter serialization, optional adaptive scaling,
 * and cross-tab persistent cooldown coordination.
 */
export class RateLimiter {
  rate: number;
  min: number;
  max: number;
  burst: number;
  adaptive: boolean;
  jitter: boolean;
  persistKey: string | null;

  tokens: number;
  last: number;
  until: number;
  okStreak: number;
  queue: Promise<void>;

  constructor({ rate, min = 1, max = rate, burst = 1, adaptive = false, jitter = false, persistKey = null }: RateLimiterOptions) {
    // Sanitize numeric bounds so invalid options (NaN, <= 0, inverted min/max) cannot cause divide-by-zero or spin loops.
    const safeMin = Number.isFinite(min) && min > 0 ? min : 1;
    const fallbackMax = Number.isFinite(rate) && rate > safeMin ? rate : safeMin;
    const safeMax = Number.isFinite(max) ? Math.max(safeMin, max) : fallbackMax;
    const safeBurst = Number.isFinite(burst) && burst >= 1 ? burst : 1;

    this.min = safeMin;
    this.max = safeMax;
    this.burst = safeBurst;
    this.adaptive = Boolean(adaptive);
    this.jitter = Boolean(jitter);
    this.persistKey = persistKey ?? null;

    this.rate = Number.isFinite(rate) ? Math.min(this.max, Math.max(this.min, rate)) : this.min;
    this.tokens = this.burst;
    this.last = Date.now();
    this.until = 0;
    this.okStreak = 0;
    this.queue = Promise.resolve();
  }

  private readStoredUntil(): number {
    if (!this.persistKey) return 0;
    try {
      const raw = store.get<unknown>(this.persistKey, 0);
      const stored = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
      return Number.isFinite(stored) && stored > 0 ? stored : 0;
    } catch {
      return 0;
    }
  }

  /** Epoch timestamp (ms) until which requests must pause, or `0` if no cooldown is active. */
  get resumeAt(): number {
    const stored = this.readStoredUntil();
    const at = Math.max(this.until, stored);
    return at > Date.now() ? at : 0;
  }

  /**
   * Updates the refill rate, clamped to `[min, max]`.
   * @param n New refill rate in tokens per minute (non-finite inputs are ignored).
   */
  setRate(n: number): void {
    if (!Number.isFinite(n)) return;
    this.rate = Math.min(this.max, Math.max(this.min, n));
  }

  /**
   * Acquires one token in strict FIFO order.
   * @param checkOrOpts Precondition callback or `{ check, signal }` options.
   * @returns Resolves when a token is granted; rejects if `check` throws or `signal` aborts.
   */
  acquire(checkOrOpts?: (() => void) | AcquireOptions): Promise<void> {
    const opts: AcquireOptions =
      typeof checkOrOpts === 'function' ? { check: checkOrOpts } : checkOrOpts ?? {};
    if (opts.signal?.aborted) {
      return Promise.reject(createAbortError(opts.signal));
    }
    const run = this.queue.then(() => this._take(opts));
    // Isolate queue tail from individual waiter rejections so a cancelled/aborted caller never breaks later callers.
    this.queue = run.catch(() => {});
    // Race outside the serialized _take loop so caller abort rejects immediately without waiting for the sleep slice.
    return raceWithSignal(run, opts.signal);
  }

  private async _take({ check, signal }: AcquireOptions = {}): Promise<void> {
    for (;;) {
      check?.();
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const now = Date.now();
      const resume = this.resumeAt;
      if (resume) {
        this.tokens = 0;
        this.last = resume;
        // Cap sleep slices at 1000 ms so check() cancellations, setRate(), and cleared cooldowns respond promptly.
        await sleep(Math.min(1000, Math.max(0, resume - now)), signal);
        continue;
      }
      // Clamp elapsed >= 0 so backward clock jumps or a future `this.last` cannot drive `tokens` negative.
      const elapsed = Math.max(0, now - this.last);
      this.tokens = Math.min(this.burst, this.tokens + (elapsed / 60000) * this.rate);
      this.last = now;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await sleep(Math.min(1000, Math.max(15, ((1 - this.tokens) / this.rate) * 60000)), signal);
    }
  }

  /** Records a successful request; after 25 consecutive successes in adaptive mode, increases rate by ~10%. */
  success(): void {
    if (this.adaptive && ++this.okStreak >= 25 && this.rate < this.max) {
      this.setRate(this.rate + Math.max(1, Math.round(this.rate * 0.1)));
      this.okStreak = 0;
    }
  }

  /**
   * Records a rate-limit response: clears burst tokens, halves `rate` if adaptive, and sets a
   * cooldown while preserving any longer cooldown already stored by another tab.
   * @param ms Cooldown duration in milliseconds (non-positive or non-finite values skip cooldown).
   */
  limit(ms: number): void {
    this.okStreak = 0;
    this.tokens = 0;
    if (this.adaptive) this.setRate(Math.floor(this.rate / 2));
    if (!Number.isFinite(ms) || !(ms > 0)) return;
    const next = Date.now() + ms * (this.jitter ? 0.9 + Math.random() * 0.3 : 1);
    if (!Number.isFinite(next)) return;
    const stored = this.readStoredUntil();
    this.until = Math.max(this.until, stored, next);
    // Only write to shared storage when extending the cooldown so shorter local limits never clobber longer cross-tab waits.
    if (this.persistKey && this.until > stored) {
      safe(() => store.set(this.persistKey!, this.until), 'persist cooldown');
    }
  }
}
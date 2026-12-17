import { randomUUID } from 'node:crypto';
import { LeaseLostError, type LeaseLostReason } from './errors.js';
import type { Holder, Store } from './store.js';
import type { Lease, LeaseFunction, LeaseOptions, RunResult } from './types.js';

export const DEFAULT_TTL_MS = 10_000;
export const MIN_TTL_MS = 1_000;
/** With a Lambda context, the signal aborts this long before the invocation times out. */
export const SAFETY_MARGIN_MS = 1_000;
/** A contender treats a lease as free only once it has been expired for this long. */
export const CLOCK_SKEW_MS = 500;
export const POLL_MS = 200;
/** However long the holder has had the key, a waiter looks again about this often, which bounds a hand-over. */
export const MAX_POLL_MS = 2_000;
/** The pause between two looks at a busy key grows to this share of the time its holder has had it. */
export const POLL_BACKOFF = 0.25;
/** Renewing four times per ttl leaves room for two failed renewals in a row before the lease expires. */
export const RENEWALS_PER_TTL = 4;
/** Without a Lambda context a lease is never renewed past this, so a leaked one cannot live forever. */
export const MAX_HOLD_MS = 15 * 60_000;

export interface LeaseDefaults {
  ttlMs: number;
  renew: boolean;
  prefix: string;
}

interface HeldLeaseParams {
  store: Store;
  key: string;
  storeKey: string;
  owner: string;
  token: number;
  expiresAt: number;
  ttlMs: number;
  renew: boolean;
  hardDeadline: number;
  /** Set only when a Lambda context was given. */
  softDeadline: number | undefined;
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

/** Keeps waiters from moving in step. */
const jitter = (ms: number) => ms * (0.5 + Math.random());

/** Returns a function that says how long the current holder has had the key, as far as this waiter can tell. */
function holderAge() {
  let token: number | undefined;
  let since = 0;
  return (holder: Holder, now: number) => {
    if (holder.token !== token) {
      token = holder.token;
      since = holder.acquiredAt ?? now;
    }
    return Math.max(now - since, 0);
  };
}

/**
 * A holder that has just taken the key is likely to give it back soon, and one that has had it for a while is not, so
 * the pause grows with the holder's age. It never runs past the moment the lease would expire, which keeps taking over
 * from a dead holder as fast as it was.
 */
function pollDelay(holder: Holder | undefined, heldForMs: number, now: number): number {
  if (!holder) return jitter(POLL_MS);
  const backoff = Math.min(Math.max(heldForMs * POLL_BACKOFF, POLL_MS), MAX_POLL_MS);
  const untilExpired = Math.max(holder.expiresAt + CLOCK_SKEW_MS - now, 0) + 1;
  return Math.min(jitter(backoff), untilExpired + Math.random() * (POLL_MS / 2));
}

class HeldLease implements Lease {
  readonly key: string;
  readonly token: number;

  readonly #params: HeldLeaseParams;
  readonly #abort = new AbortController();
  #expiresAt: number;
  #expiryTimer: NodeJS.Timeout | undefined;
  #deadlineTimer: NodeJS.Timeout | undefined;
  #renewTimer: NodeJS.Timeout | undefined;
  #renewing = false;
  #released: Promise<void> | undefined;

  constructor(params: HeldLeaseParams) {
    this.#params = params;
    this.key = params.key;
    this.token = params.token;
    this.#expiresAt = params.expiresAt;
    this.#scheduleExpiry();
    this.#scheduleDeadline();
    if (params.renew) {
      this.#renewTimer = setInterval(() => void this.#renew(), params.ttlMs / RENEWALS_PER_TTL).unref();
    }
  }

  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  release(): Promise<void> {
    this.#released ??= this.#release();
    return this.#released;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.release();
  }

  async #release(): Promise<void> {
    this.#stopTimers();
    try {
      await this.#params.store.release(this.#params.storeKey, this.#params.owner);
    } catch {
      // Releasing is best effort: a lease that could not be released expires by itself.
    }
  }

  #scheduleExpiry(): void {
    clearTimeout(this.#expiryTimer);
    this.#expiryTimer = setTimeout(() => this.#lose('expired'), this.#expiresAt - Date.now()).unref();
  }

  #scheduleDeadline(): void {
    const { softDeadline } = this.#params;
    if (softDeadline === undefined) return;
    this.#deadlineTimer = setTimeout(() => {
      this.#abort.abort(new DOMException('The Lambda invocation is about to time out', 'TimeoutError'));
    }, softDeadline - Date.now()).unref();
  }

  async #renew(): Promise<void> {
    if (this.#renewing || this.#released) return;
    const { store, storeKey, owner, ttlMs, hardDeadline } = this.#params;
    const expiresAt = Math.min(Date.now() + ttlMs, hardDeadline);
    if (expiresAt <= this.#expiresAt) return;

    this.#renewing = true;
    try {
      const renewed = await store.renew(storeKey, owner, expiresAt);
      if (this.#released) return;
      if (!renewed) return this.#lose('taken');
      this.#expiresAt = expiresAt;
      this.#scheduleExpiry();
    } catch {
      // A failed renewal is retried on the next tick. The expiry timer covers the case where none succeeds.
    } finally {
      this.#renewing = false;
    }
  }

  #lose(reason: LeaseLostReason): void {
    if (this.#released) return;
    this.#stopTimers();
    this.#abort.abort(new LeaseLostError(this.key, reason));
  }

  #stopTimers(): void {
    clearTimeout(this.#expiryTimer);
    clearTimeout(this.#deadlineTimer);
    clearInterval(this.#renewTimer);
  }
}

function assertKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || key.length === 0) throw new TypeError('lease key must be a non-empty string');
}

export function assertTtl(ttlMs: unknown): asserts ttlMs is number {
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs < MIN_TTL_MS) {
    throw new RangeError(`ttlMs must be a number of at least ${MIN_TTL_MS}`);
  }
}

function assertWait(waitMs: unknown): asserts waitMs is number {
  if (typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs < 0) {
    throw new RangeError('waitMs must be a non-negative number');
  }
}

async function acquire(
  store: Store,
  defaults: LeaseDefaults,
  key: string,
  options: LeaseOptions,
): Promise<Lease | null> {
  const ttlMs = options.ttlMs ?? defaults.ttlMs;
  const renew = options.renew ?? defaults.renew;
  const waitMs = options.waitMs ?? 0;
  const { signal } = options;
  assertKey(key);
  assertTtl(ttlMs);
  assertWait(waitMs);
  signal?.throwIfAborted();

  const start = Date.now();
  const remaining = options.context?.getRemainingTimeInMillis();
  const hardDeadline = start + (remaining ?? MAX_HOLD_MS);
  const softDeadline = remaining === undefined ? undefined : hardDeadline - SAFETY_MARGIN_MS;
  const lastUsefulMoment = softDeadline ?? hardDeadline;
  const giveUpAt = Math.min(start + waitMs, lastUsefulMoment);

  const storeKey = defaults.prefix + key;
  const owner = randomUUID();
  const heldFor = holderAge();

  for (;;) {
    const now = Date.now();
    if (now >= lastUsefulMoment) return null;

    // Without renewal the lease has to cover the whole invocation in one go.
    const expiresAt = !renew && remaining !== undefined ? hardDeadline : Math.min(now + ttlMs, hardDeadline);
    const result = await store.acquire({
      key: storeKey,
      owner,
      freeBefore: now - CLOCK_SKEW_MS,
      expiresAt,
      acquiredAt: now,
    });
    if (result.acquired) {
      if (signal?.aborted) {
        // The caller gave up while the write was in flight. Hand the key back instead of leaking it.
        await store.release(storeKey, owner).catch(() => {});
        throw signal.reason;
      }
      return new HeldLease({
        store,
        key,
        storeKey,
        owner,
        token: result.token,
        expiresAt,
        ttlMs,
        renew,
        hardDeadline,
        softDeadline,
      });
    }

    const failedAt = Date.now();
    const waitLeft = giveUpAt - failedAt;
    if (waitLeft <= 0) return null;
    const { holder } = result;
    const pause = pollDelay(holder, holder ? heldFor(holder, failedAt) : 0, failedAt);
    await sleep(Math.min(waitLeft, pause), signal);
    signal?.throwIfAborted();
  }
}

type Task<T> = (lease: Lease) => T | Promise<T>;

export function createLeaseFunction(getStore: () => Store, defaults: LeaseDefaults): LeaseFunction {
  const lease = (key: string, options: LeaseOptions = {}) => acquire(getStore(), defaults, key, options);

  async function run<T>(key: string, optionsOrTask: LeaseOptions | Task<T>, task?: Task<T>): Promise<RunResult<T>> {
    const [options, fn] = typeof optionsOrTask === 'function' ? [{}, optionsOrTask] : [optionsOrTask, task];
    if (typeof fn !== 'function') throw new TypeError('lease.run needs a function to run');

    const held = await lease(key, options);
    if (!held) return { acquired: false };
    try {
      return { acquired: true, value: await fn(held) };
    } finally {
      await held.release();
    }
  }

  return Object.assign(lease, { run });
}

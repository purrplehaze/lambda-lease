import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LeaseLostError } from '../../src/errors.js';
import {
  CLOCK_SKEW_MS,
  createLeaseFunction,
  DEFAULT_TTL_MS,
  type LeaseDefaults,
  MAX_HOLD_MS,
  MAX_POLL_MS,
  POLL_MS,
  SAFETY_MARGIN_MS,
} from '../../src/lease.js';
import { MemoryStore } from './memory-store.js';

const setup = (overrides: Partial<LeaseDefaults> = {}) => {
  const store = new MemoryStore();
  const lease = createLeaseFunction(() => store, { ttlMs: DEFAULT_TTL_MS, renew: true, prefix: '', ...overrides });
  return { store, lease };
};

/** A Lambda context whose remaining time counts down with the fake clock. */
const contextWith = (timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs;
  return { getRemainingTimeInMillis: () => deadline - Date.now() };
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('acquiring', () => {
  it('returns a lease for a free key', async () => {
    const { lease } = setup();

    const held = await lease('job');

    expect(held).not.toBeNull();
    expect(held?.key).toBe('job');
    expect(held?.signal.aborted).toBe(false);
  });

  it('returns null while someone else holds the key', async () => {
    const { lease } = setup();
    await lease('job');

    expect(await lease('job')).toBeNull();
  });

  it('keeps separate keys independent', async () => {
    const { lease } = setup();
    await lease('a');

    expect(await lease('b')).not.toBeNull();
  });

  it('hands out a growing token for every acquisition of a key', async () => {
    const { lease } = setup();

    const first = await lease('job');
    await first?.release();
    const second = await lease('job');
    await second?.release();
    const third = await lease('job');

    expect([first?.token, second?.token, third?.token]).toEqual([1, 2, 3]);
  });

  it('stores the key with the configured prefix', async () => {
    const { lease, store } = setup({ prefix: 'billing:' });

    const held = await lease('job');

    expect(held?.key).toBe('job');
    expect([...store.items.keys()]).toEqual(['billing:job']);
  });

  it('takes over a lease whose holder stopped renewing', async () => {
    const { lease } = setup();
    await lease('job', { renew: false, ttlMs: 2_000 });

    await vi.advanceTimersByTimeAsync(2_000 + CLOCK_SKEW_MS + 1);

    expect(await lease('job')).not.toBeNull();
  });

  it('does not take over an expired lease inside the clock skew allowance', async () => {
    const { lease } = setup();
    await lease('job', { renew: false, ttlMs: 2_000 });

    await vi.advanceTimersByTimeAsync(2_000 + CLOCK_SKEW_MS - 1);

    expect(await lease('job')).toBeNull();
  });

  it.each([
    ['an empty key', () => setup().lease('')],
    ['a ttl below one second', () => setup().lease('job', { ttlMs: 999 })],
    ['a negative wait', () => setup().lease('job', { waitMs: -1 })],
  ])('rejects %s', async (_, call) => {
    await expect(call()).rejects.toThrow();
  });
});

describe('waiting', () => {
  it('gets the lease once the holder releases it', async () => {
    const { lease } = setup();
    const holder = await lease('job');

    const waiting = lease('job', { waitMs: 5_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    await holder?.release();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await waiting).not.toBeNull();
  });

  it('gives up with null when the wait runs out', async () => {
    const { lease } = setup();
    await lease('job');

    const waiting = lease('job', { waitMs: 3_000 });
    await vi.advanceTimersByTimeAsync(3_000);

    expect(await waiting).toBeNull();
  });

  it('does not wait past the point where the invocation could still use the lease', async () => {
    const { lease } = setup();
    await lease('job');

    const waiting = lease('job', { waitMs: 60_000, context: contextWith(5_000) });
    await vi.advanceTimersByTimeAsync(5_000 - SAFETY_MARGIN_MS);

    expect(await waiting).toBeNull();
  });
});

describe('the cost of waiting', () => {
  /** Makes every pause exactly its nominal length. */
  const withoutJitter = () => vi.spyOn(Math, 'random').mockReturnValue(0.5);

  const attemptsWhileWaiting = async (lease: ReturnType<typeof setup>['lease'], store: MemoryStore, waitMs: number) => {
    const acquire = vi.spyOn(store, 'acquire');
    const waiting = lease('job', { waitMs });
    await vi.advanceTimersByTimeAsync(waitMs);
    expect(await waiting).toBeNull();
    return acquire.mock.calls.length;
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('looks often at a key that was only just taken', async () => {
    withoutJitter();
    const { lease, store } = setup();
    await lease('job');

    expect(await attemptsWhileWaiting(lease, store, 3 * POLL_MS)).toBe(4);
  });

  it('looks rarely at a key its holder has had for a long time', async () => {
    withoutJitter();
    const { lease, store } = setup();
    await lease('job');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(await attemptsWhileWaiting(lease, store, 10 * MAX_POLL_MS)).toBe(11);
  });

  it('slows down gradually as the holder keeps the key', async () => {
    withoutJitter();
    const { lease, store } = setup();
    await lease('job');

    // 150 attempts before the pause started to grow with the holder's age.
    expect(await attemptsWhileWaiting(lease, store, 30_000)).toBeLessThan(30);
  });

  it('starts over when the key changes hands', async () => {
    withoutJitter();
    const { lease, store } = setup();
    const first = await lease('job');
    await vi.advanceTimersByTimeAsync(60_000);
    const acquire = vi.spyOn(store, 'acquire');
    const waiting = lease('job', { waitMs: MAX_POLL_MS + 3 * POLL_MS });
    await vi.advanceTimersByTimeAsync(MAX_POLL_MS - 1);
    await first?.release();
    await lease('job');
    acquire.mockClear();

    await vi.advanceTimersByTimeAsync(3 * POLL_MS + 1);

    expect(await waiting).toBeNull();
    expect(acquire).toHaveBeenCalledTimes(4);
  });

  it('takes over from a dead holder as soon as its lease has expired', async () => {
    withoutJitter();
    const { lease } = setup();
    await lease('job', { renew: false, ttlMs: 10_000 });
    await vi.advanceTimersByTimeAsync(9_000);

    const waiting = lease('job', { waitMs: 60_000 });
    await vi.advanceTimersByTimeAsync(1_000 + CLOCK_SKEW_MS + POLL_MS);

    expect(await Promise.race([waiting, 'still waiting'])).toHaveProperty('token', 2);
  });

  it('measures the age of a holder that did not record it from the first look', async () => {
    withoutJitter();
    const { lease, store } = setup();
    store.omitAcquiredAt = true;
    await lease('job');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(await attemptsWhileWaiting(lease, store, 3 * POLL_MS)).toBe(4);
  });

  it('keeps the short pause with a store that cannot say who holds the key', async () => {
    withoutJitter();
    const { lease, store } = setup();
    store.hideHolder = true;
    await lease('job');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(await attemptsWhileWaiting(lease, store, 3 * POLL_MS)).toBe(4);
  });
});

describe('cancelling with a signal', () => {
  it('rejects with the reason of the signal when it aborts during the wait', async () => {
    const { lease } = setup();
    await lease('job');
    const controller = new AbortController();
    const reason = new Error('request cancelled');

    const waiting = lease('job', { waitMs: 60_000, signal: controller.signal });
    const outcome = expect(waiting).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort(reason);

    await outcome;
  });

  it('stops waiting at once instead of finishing the current pause', async () => {
    const { lease, store } = setup();
    await lease('job');
    const acquire = vi.spyOn(store, 'acquire');
    const controller = new AbortController();

    const waiting = lease('job', { waitMs: 60_000, signal: controller.signal });
    const outcome = expect(waiting).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await outcome;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(acquire).toHaveBeenCalledTimes(1);
  });

  it('rejects without touching the store when the signal has already aborted', async () => {
    const { lease, store } = setup();

    await expect(lease('job', { signal: AbortSignal.abort() })).rejects.toThrow();

    expect(store.items.size).toBe(0);
  });

  it('gives the key back when the signal aborts while the lease is being taken', async () => {
    const { lease, store } = setup();
    const controller = new AbortController();
    store.duringAcquire = () => controller.abort();

    await expect(lease('job', { signal: controller.signal })).rejects.toThrow();
    store.duringAcquire = undefined;

    expect(await lease('job')).not.toBeNull();
  });

  it('leaves a lease that is already held alone', async () => {
    const { lease } = setup();
    const controller = new AbortController();
    const held = await lease('job', { signal: controller.signal });

    controller.abort();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(held?.signal.aborted).toBe(false);
    expect(await lease('job')).toBeNull();
  });

  it('passes the cancellation through lease.run', async () => {
    const { lease } = setup();
    await lease('job');
    const task = vi.fn();

    await expect(lease.run('job', { waitMs: 1_000, signal: AbortSignal.abort() }, task)).rejects.toThrow();

    expect(task).not.toHaveBeenCalled();
  });
});

describe('renewal', () => {
  it('keeps the lease alive well past its ttl', async () => {
    const { lease } = setup();
    const held = await lease('job', { ttlMs: 3_000 });

    await vi.advanceTimersByTimeAsync(30_000);

    expect(held?.signal.aborted).toBe(false);
    expect(await lease('job')).toBeNull();
  });

  it('aborts the signal when another holder took the lease', async () => {
    const { lease, store } = setup();
    const held = await lease('job', { ttlMs: 3_000 });

    store.steal('job');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(held?.signal.aborted).toBe(true);
    expect(held?.signal.reason).toBeInstanceOf(LeaseLostError);
    expect(held?.signal.reason).toMatchObject({ key: 'job', reason: 'taken' });
  });

  it('survives two failed renewals in a row', async () => {
    const { lease, store } = setup();
    const held = await lease('job', { ttlMs: 3_000 });

    store.failRenewals = true;
    await vi.advanceTimersByTimeAsync(2_000);
    store.failRenewals = false;
    await vi.advanceTimersByTimeAsync(10_000);

    expect(held?.signal.aborted).toBe(false);
  });

  it('aborts the signal at expiry when no renewal gets through', async () => {
    const { lease, store } = setup();
    const held = await lease('job', { ttlMs: 3_000 });

    store.failRenewals = true;
    await vi.advanceTimersByTimeAsync(3_000);

    expect(held?.signal.reason).toMatchObject({ reason: 'expired' });
  });

  it('does not renew when renewal is switched off', async () => {
    const { lease } = setup();
    const held = await lease('job', { renew: false, ttlMs: 3_000 });

    await vi.advanceTimersByTimeAsync(3_000);

    expect(held?.signal.reason).toMatchObject({ reason: 'expired' });
  });

  it('stops renewing a lease that was never released', async () => {
    const { lease } = setup();
    const leaked = await lease('job');

    await vi.advanceTimersByTimeAsync(MAX_HOLD_MS + CLOCK_SKEW_MS + 1);

    expect(leaked?.signal.reason).toMatchObject({ reason: 'expired' });
    expect(await lease('job')).not.toBeNull();
  });
});

describe('with a Lambda context', () => {
  it('aborts the signal shortly before the invocation times out', async () => {
    const { lease } = setup();
    const held = await lease('job', { context: contextWith(30_000) });

    await vi.advanceTimersByTimeAsync(30_000 - SAFETY_MARGIN_MS - 1);
    expect(held?.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(held?.signal.reason).toMatchObject({ name: 'TimeoutError' });
  });

  it('never extends the lease beyond the end of the invocation', async () => {
    const { lease, store } = setup();
    const start = Date.now();
    await lease('job', { context: contextWith(30_000) });

    await vi.advanceTimersByTimeAsync(40_000);

    expect(store.items.get('job')?.expiresAt).toBe(start + 30_000);
  });

  it('holds the lease for the whole invocation when renewal is off', async () => {
    const { lease, store } = setup();
    const start = Date.now();

    await lease('job', { context: contextWith(30_000), renew: false, ttlMs: 2_000 });

    expect(store.items.get('job')?.expiresAt).toBe(start + 30_000);
  });

  it('returns null when the invocation has no usable time left', async () => {
    const { lease, store } = setup();

    expect(await lease('job', { context: contextWith(SAFETY_MARGIN_MS) })).toBeNull();
    expect(store.items.size).toBe(0);
  });
});

describe('releasing', () => {
  it('frees the key for the next caller', async () => {
    const { lease } = setup();
    const held = await lease('job');

    await held?.release();

    expect(await lease('job')).not.toBeNull();
  });

  it('can be called more than once', async () => {
    const { lease } = setup();
    const first = await lease('job');
    await first?.release();
    const second = await lease('job');

    await first?.release();

    expect(await lease('job')).toBeNull();
    expect(second?.signal.aborted).toBe(false);
  });

  it('does not throw when the store is unavailable', async () => {
    const { lease, store } = setup();
    const held = await lease('job');
    store.failReleases = true;

    await expect(held?.release()).resolves.toBeUndefined();
  });

  it('does not abort the signal', async () => {
    const { lease } = setup();
    const held = await lease('job', { ttlMs: 3_000 });

    await held?.release();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(held?.signal.aborted).toBe(false);
  });

  it('happens automatically at the end of an `await using` block', async () => {
    const { lease } = setup();

    {
      await using held = await lease('job');
      expect(held).not.toBeNull();
    }

    expect(await lease('job')).not.toBeNull();
  });

  it('lets `await using` hold a null without failing', async () => {
    const { lease } = setup();
    await lease('job');

    await using held = await lease('job');

    expect(held).toBeNull();
  });
});

describe('run', () => {
  it('returns the value of the function and releases afterwards', async () => {
    const { lease } = setup();

    const result = await lease.run('job', (held) => `token ${held.token}`);

    expect(result).toEqual({ acquired: true, value: 'token 1' });
    expect(await lease('job')).not.toBeNull();
  });

  it('reports a busy key without calling the function', async () => {
    const { lease } = setup();
    await lease('job');
    const task = vi.fn();

    const result = await lease.run('job', task);

    expect(result).toEqual({ acquired: false });
    expect(task).not.toHaveBeenCalled();
  });

  it('releases when the function throws', async () => {
    const { lease } = setup();

    await expect(
      lease.run('job', () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(await lease('job')).not.toBeNull();
  });

  it('accepts options before the function', async () => {
    const { lease } = setup();
    await lease('job');

    const running = lease.run('job', { waitMs: 1_000 }, () => 'done');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await running).toEqual({ acquired: false });
  });
});

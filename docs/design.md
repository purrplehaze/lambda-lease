# Design

This document explains how lambda-lease works and why it is built this way.

## Goals

1. A lock that fits how Lambda runs code: hard deadlines, frozen processes, concurrent invocations in one process.
2. An API small enough to remember.
3. Stated guarantees, including the ones it does not give.

Out of scope for now: other storage backends, reentrant leases, read/write leases and semaphores.

## The item

One DynamoDB item per key.

| Attribute    | Type   | Meaning                                                         |
| ------------ | ------ | --------------------------------------------------------------- |
| `pk`         | string | The key, with the configured prefix                             |
| `owner`      | string | Random id of the current holder. Absent when the key is free    |
| `token`      | number | Counter, incremented on every acquisition                       |
| `expiresAt`  | number | Epoch milliseconds after which the lease no longer counts       |
| `acquiredAt` | number | Epoch milliseconds when the holder took the key                 |
| `acquiredBy` | string | The `owner` that wrote `acquiredAt`                             |
| `purgeAt`    | number | Epoch seconds for DynamoDB's TTL, 30 days after the last expiry |

## Three writes

Every operation is a single conditional `UpdateItem`. There are no reads, no transactions and no deletes, which is why
one IAM permission is enough.

**Acquire**

```
SET owner = :owner, expiresAt = :expiresAt, acquiredAt = :now, acquiredBy = :owner, purgeAt = :purgeAt
ADD token 1
IF  attribute_not_exists(owner) OR expiresAt < :freeBefore OR owner = :owner
```

The write asks DynamoDB to return the existing item when the condition fails (`ReturnValuesOnConditionCheckFailure`).
That costs no extra capacity and no extra permission, and it tells a refused caller who is in the way.

The first clause covers a new or released key, the second an expired one. The third makes the write safe to retry: if
the first attempt reached DynamoDB but its response was lost, the SDK's retry would otherwise see its own lease and
report the key as busy. A retry can increment the token twice, which is harmless because the token only has to grow.

**Renew**

```
SET expiresAt = :expiresAt, purgeAt = :purgeAt
IF  owner = :owner
```

**Release**

```
REMOVE owner
IF  owner = :owner
```

Release keeps the item, so the token survives. Only the owner can renew or release, so a holder that lost its lease
cannot disturb the next one.

## Expiry is checked in the write, not by TTL

DynamoDB's TTL deletes items in the background and can lag well behind the timestamp. It is used only to clean up keys
that have been idle for a month. Whether a lease is still valid is decided by the condition on `expiresAt` at the
moment someone tries to take the key.

## Time

The holder computes `expiresAt` from its own clock, and a contender compares it with its own clock. Two things keep
that honest:

- A contender treats a lease as free only when it has been expired for 500 ms (`freeBefore = now - 500`). This absorbs
  ordinary clock differences between Lambda environments, which synchronise their clocks.
- The holder stops trusting its lease at `expiresAt` by its own clock: the signal aborts with `LeaseLostError`.

AWS's Java lock client takes a different route: a contender watches the record and takes over only when it has not
changed for a full lease duration, which needs no clock agreement at all. The price is that taking over a dead lease
always costs one full lease duration of waiting, plus a read. For short-lived functions that delay is expensive, so
this library accepts a dependency on roughly synchronised clocks and says so.

Neither approach protects against a holder that is paused for longer than its lease and then continues. That is what
the fencing token is for.

## The fencing token

`token` is incremented inside the acquiring write, so two holders of the same key can never see the same value, and a
later holder always sees a larger one. A resource that stores the highest token it has accepted can reject writes from
a stale holder.

The token restarts at 1 if the item is purged after 30 idle days. A resource that keeps tokens for longer than that
should treat a key with no activity for a month as new.

## Lambda specifics

**Deadline.** With a `context`, the library reads the remaining time once, when the lease is requested:

- `hardDeadline` is the moment the invocation times out. `expiresAt` is never set past it, so a lease cannot outlive
  the invocation that took it.
- One second before that, the signal aborts with a `TimeoutError`. Renewal continues until the hard deadline so the
  lease stays valid while the handler unwinds and releases.
- If less than a second remains, the call resolves to `null` without writing anything.

**Frozen processes.** Lambda freezes the process between invocations, and timers do not run while it is frozen. That is
fine for a lease released inside the invocation. A lease that is leaked would resume renewing when the process thaws
for a later invocation, so renewal is capped: at the hard deadline with a `context`, and at 15 minutes without one.

**Concurrent invocations.** On Lambda Managed Instances one process handles several invocations at once. The library
keeps no module-level state per invocation: every lease has its own owner id, timers and `AbortController`.

**Timers are unref'd.** A held lease never keeps the process alive, which is also how `AbortSignal.timeout()`
behaves. The consequence showed up in the end-to-end tests: a handler that awaits nothing but the signal's `abort`
event has an empty event loop, and the Lambda runtime exits. Real handlers have I/O in flight, which keeps it alive.

## Renewal

With `renew: true` a timer fires every `ttlMs / 4`. A renewal that fails for a transient reason is retried on the next
tick, on top of the AWS SDK's own retries, so the lease survives two failed renewals in a row but not three. A separate timer fires at `expiresAt` and aborts the signal if no renewal
got through in time. A renewal rejected by the condition means someone else holds the key, and the signal aborts at
once.

With `renew: false` there is no timer. With a `context` the lease is written once with `expiresAt = hardDeadline`.

## Waiting

A failed attempt is a write and is billed as one, so the question is how seldom a waiter can look without making the
hand-over slow. A refused attempt returns the holder's `expiresAt` and `acquiredAt`, and the waiter uses them
like this:

- **The pause grows with the holder's age.** A holder that took the key a moment ago is likely to give it back soon,
  and one that has had it for a minute is not. The pause is a quarter of the time the holder has had the key, no less
  than 200 ms and no more than 2 s, then varied at random by half either way to keep waiters from moving in step. So a
  release is noticed after about an eighth of the hold time on average, and after 1 s on average for any hold longer
  than 8 s. Waiting 30 s for one holder takes about 25 writes where a fixed 200 ms pause took 150.
- **The age comes from `acquiredAt`,** so a caller that arrives at a long-held key is slow from its first attempt, and
  a new holder starts short again. A holder on a version that does not write it leaves an earlier holder's value on the item, so `acquiredAt` counts
  only when `acquiredBy` names the current owner. Otherwise the key is polled at the short pause.
- **The pause never runs past `expiresAt` plus the clock allowance.** A dead holder's key is taken over as soon as the
  condition allows, exactly as before. This is all `expiresAt` is used for: with renewal on it keeps moving and only
  says that the holder is alive, not when it will release, which is why the pause is based on age instead.

A waiter gives up when `waitMs` has passed, or earlier if the invocation would no longer have useful time left.

What it costs: a slowed-down waiter leaves the key unwatched for up to 3 s, and a caller whose first attempt falls
into that gap after a release takes the key ahead of it. The more callers try a long-held key without waiting, the
more often a waiter runs out of `waitMs` where the fixed 200 ms pause would have won. In a simulation with a key held
10 s at a time, one caller waiting 30 s and another caller trying once a second, the waiter timed out in 20% of runs
instead of 0.1%; with a try every 3 s it was 3%. Lowering `MAX_POLL_MS` trades writes back for a narrower gap.

What this does not improve: many callers queueing for a key that is held for a few milliseconds at a time. Every
hand-over is a new holder, so they all stay at the short pause, about five writes a second each.

Reading the item before writing was considered. An eventually consistent `GetItem` costs about a tenth of a write, so
polling by read would cut the bill further at any interval. It would also make every caller need a second permission,
`dynamodb:GetItem`, and break the ones deployed with `UpdateItem` only. It stays out until there is a need that the
backoff does not cover.

A caller can pass its own `AbortSignal`. Busy and timed out are ordinary outcomes and resolve to `null`, but a
cancellation is the caller's own decision to stop, so it rejects with the signal's reason, the way `fetch` and Node's
timers do. If the signal aborts while the acquiring write is in flight and that write succeeds, the key is released
again before the call rejects, so a cancelled call never leaves a lease behind. Once a lease is returned, the caller's
signal has no further effect on it.

There is no queue and no fairness: whichever caller writes first after a release gets the key. A holder that releases
and immediately asks again writes before any sleeping waiter wakes up, so in a tight loop it can keep the key for
several rounds. In the end-to-end tests with five such loops, a waiter needed up to 1.2 s for a key that was held for
a few milliseconds at a time.

## Failure behaviour

| Situation                               | Result                                                   |
| --------------------------------------- | -------------------------------------------------------- |
| Key is held by someone else             | `null`                                                   |
| Wait ran out                            | `null`                                                   |
| The caller's `signal` aborted           | The call rejects with the signal's reason                |
| Table missing, no permission, throttled | The call rejects with the AWS SDK error                  |
| Renewal keeps failing                   | Signal aborts at expiry with `LeaseLostError('expired')` |
| Someone else took the key               | Signal aborts with `LeaseLostError('taken')`             |
| Release fails                           | Swallowed. The lease expires by itself                   |
| Function crashes while holding          | Key frees itself after `ttlMs` plus 500 ms               |

## Testing

- **Unit tests** run the lease logic against an in-memory store with a fake clock. They cover renewal, expiry,
  deadlines, release and how often a waiter looks.
- **Integration tests** run the real store against DynamoDB Local, including a contention test: 20 workers take the
  same key 5 times each, and the test fails if two of them are ever inside at once or if tokens repeat or go backwards.

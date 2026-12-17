# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Until 1.0, minor versions may contain breaking changes.

## Unreleased

### Changed

- Waiting for a busy key costs fewer writes. A failed attempt now learns how long the holder has had the key, and the
  pause before the next attempt grows with that, from 100 to 300 ms up to 1 to 3 s. Waiting 30 seconds for one holder
  takes about 25 writes instead of 150. A lease that expires is still taken over as soon as it can be. A waiter
  that has slowed down is more likely to lose a released key to a caller that asks at that moment.
- The lease item has two new attributes, `acquiredAt` and `acquiredBy`. No migration or new permission is needed, and callers on 0.2.0 can
  share a table with newer ones.

## 0.2.0 - 2026-12-13

### Added

- `signal` option: an `AbortSignal` that cancels a call to `lease()` or `lease.run()` while it waits for a busy key. The
  call rejects with the signal's reason, and a lease taken in the same instant is released again.

## 0.1.0 - 2026-12-13

First release.

### Added

- `createLease(config)` returning `lease(key, options)`, which resolves to a lease or to `null` when the key is busy.
- `lease.run(key, options, fn)` for code that cannot use `await using`.
- Leases bounded by the Lambda invocation deadline when the `context` is passed.
- `lease.signal`, which aborts when the lease is lost or the invocation is about to time out.
- Fencing token on every lease.
- Background renewal, on by default, with `renew: false` to hold a lease for the whole invocation in one write.
- `waitMs` to wait for a busy key.

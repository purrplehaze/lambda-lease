# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Until 1.0, minor versions may contain breaking changes.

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

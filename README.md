# lambda-lease

[![npm](https://img.shields.io/npm/v/lambda-lease)](https://www.npmjs.com/package/lambda-lease)
[![CI](https://github.com/purrplehaze/lambda-lease/actions/workflows/ci.yml/badge.svg)](https://github.com/purrplehaze/lambda-lease/actions/workflows/ci.yml)

Distributed locks for AWS Lambda, backed by DynamoDB.

```ts
import { createLease } from 'lambda-lease';

const lease = createLease({ table: 'leases' });

export const handler = async (event: { accountId: string }, context: Context) => {
  await using held = await lease(`account#${event.accountId}`, { context });
  if (!held) return; // someone else is on it

  await refreshAccount(event.accountId, { signal: held.signal });
}; // released here, also when the code throws
```

> **Status:** pre-release. The API may still change before 1.0. It is tested end to end on AWS Lambda but has not run
> in a production system yet.

## Why another lock library

The existing DynamoDB lock clients follow AWS's Java lock client, which was designed for long-running processes. Lambda
is different in ways that matter for a lock:

- **An invocation has a hard deadline.** A lease taken here never outlives it, and `held.signal` aborts shortly before
  the timeout so your code can stop cleanly.
- **A process can serve several invocations at once** on Lambda Managed Instances. Every lease is its own object; there
  is no shared per-invocation state.
- **A paused holder can wake up late.** Every lease carries a fencing token, so your writes can reject a stale holder.

It is also small: one function, a handful of options, and no dependencies besides the AWS SDK that Lambda already
ships.

## Install

```sh
npm install lambda-lease
```

Requires Node.js 22.12 or newer and `@aws-sdk/client-dynamodb` v3, which the Lambda Node.js runtimes include.

## Table

One table with a string partition key named `pk`. Turn on TTL for the `purgeAt` attribute so idle items get cleaned up.
The function needs a single permission: `dynamodb:UpdateItem`.

```hcl
resource "aws_dynamodb_table" "leases" {
  name         = "leases"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"

  attribute {
    name = "pk"
    type = "S"
  }

  ttl {
    attribute_name = "purgeAt"
    enabled        = true
  }
}
```

## Usage

### Skip when busy

`lease(key)` resolves to a lease, or to `null` when someone else holds the key.

```ts
await using held = await lease('nightly-report', { context });
if (!held) return;
```

`await using` releases the lease at the end of the block. It accepts `null`, so no extra branching is needed.

`await using` is native syntax on the Node.js 24 runtime. On Node.js 22 it works when your build step compiles it down,
which TypeScript 5.2+ and esbuild do. Without a build step on Node.js 22, use the callback form below.

### Wait for it

```ts
await using held = await lease('nightly-report', { context, waitMs: 5_000 });
if (!held) throw new Error('still busy after 5 seconds');
```

Pass a `signal` to stop waiting early, for example when the request you are serving is cancelled. The call then rejects
with the signal's reason, as `fetch` does.

```ts
await using held = await lease('nightly-report', { context, waitMs: 5_000, signal: request.signal });
```

### Callback form

```ts
const result = await lease.run('nightly-report', { context }, async (held) => {
  return buildReport({ signal: held.signal });
});
if (result.acquired) console.log(result.value);
```

### Stop work when the lease ends

`held.signal` is a standard `AbortSignal`. It aborts when:

- the lease was lost: `signal.reason` is a `LeaseLostError` with `reason` set to `'taken'` or `'expired'`;
- the invocation is about to time out: `signal.reason` is a `TimeoutError`, one second before the Lambda deadline.

Pass it to anything that accepts a signal, such as `fetch` or AWS SDK calls.

### Guard writes with the fencing token

A lease is a promise that holds only while clocks and networks behave. If a holder is paused for longer than its lease,
someone else can take the key while the first holder still believes it owns it. `held.token` closes that gap: it grows
with every acquisition of a key, so the resource you write to can refuse an older holder.

```ts
await dynamo.send(
  new UpdateItemCommand({
    TableName: 'accounts',
    Key: { id: { S: accountId } },
    UpdateExpression: 'SET balance = :balance, leaseToken = :token',
    ConditionExpression: 'attribute_not_exists(leaseToken) OR leaseToken <= :token',
    ExpressionAttributeValues: { ':balance': { N: '42' }, ':token': { N: String(held.token) } },
  }),
);
```

### SQS batches

Take a lease per record and report the busy ones as failed, so only those are retried.

```ts
export const handler = async (event: SQSEvent, context: Context): Promise<SQSBatchResponse> => {
  const batchItemFailures: SQSBatchItemFailure[] = [];

  for (const record of event.Records) {
    const { accountId } = JSON.parse(record.body);
    const result = await lease.run(`account#${accountId}`, { context }, () => refreshAccount(accountId));
    if (!result.acquired) batchItemFailures.push({ itemIdentifier: record.messageId });
  }

  return { batchItemFailures };
};
```

## API

### `createLease(config)`

| Option   | Default      | Meaning                                                     |
| -------- | ------------ | ----------------------------------------------------------- |
| `table`  | required     | DynamoDB table name                                         |
| `client` | a new client | Your own `DynamoDBClient`, to share configuration           |
| `ttlMs`  | `10000`      | How long a lease survives without renewal. At least 1000    |
| `renew`  | `true`       | Renew in the background while the lease is held             |
| `prefix` | `''`         | Prepended to every key, so several apps can share one table |

Returns the `lease` function.

### `lease(key, options?)`

| Option    | Default     | Meaning                                                           |
| --------- | ----------- | ----------------------------------------------------------------- |
| `context` | none        | The Lambda context. Bounds the lease by the invocation's deadline |
| `waitMs`  | `0`         | How long to wait for a busy key                                   |
| `signal`  | none        | An `AbortSignal` that cancels the call                            |
| `ttlMs`   | from config | Override for this call                                            |
| `renew`   | from config | Override for this call                                            |

Resolves to a `Lease` or `null`. It rejects when your `signal` aborts, and otherwise only when something is wrong:
invalid arguments, a missing table, missing permissions, or DynamoDB being unreachable.

### `lease.run(key, options?, fn)`

Runs `fn(lease)` while holding the lease and releases it afterwards. Resolves to `{ acquired: true, value }` or
`{ acquired: false }`.

### `Lease`

| Member      | Meaning                                                              |
| ----------- | -------------------------------------------------------------------- |
| `key`       | The key you asked for                                                |
| `token`     | Fencing token. Grows with every acquisition of the key               |
| `signal`    | Aborts when the lease is lost or the invocation is about to time out |
| `release()` | Gives the lease up. Never throws; calling it again does nothing      |

## Renewal

By default a lease lasts 10 seconds and is renewed four times within that while your code runs, so two failed renewals
in a row are tolerated. If the function crashes, the key frees itself about 10 seconds later.

Set `renew: false` to skip the background timer. With a `context`, the lease then lasts until the invocation's deadline
in one write. That suits short functions and CPU-heavy code that would starve a timer, at the cost of slower recovery
after a crash: the key stays taken until the original deadline.

Always pass `context` in a Lambda handler. Without it the library cannot see the deadline, and a lease that is never
released keeps renewing for up to 15 minutes.

## Guarantees and limits

- **Mutual exclusion while clocks agree.** Expiry is compared against the caller's clock. A contender waits an extra
  500 ms after expiry before taking a key, which covers ordinary clock differences between Lambda environments.
- **Not a substitute for fencing.** A process paused past its lease can still act on a key it no longer holds. Use
  `token` wherever a stale write would do damage.
- **Tokens restart if an item is purged.** Released items are kept for 30 days of inactivity so the token keeps
  growing. After that DynamoDB removes the item and the next token for that key is 1.
- **Waiting costs writes.** A waiting caller retries about five times a second at first and slows down while the same
  holder keeps the key, to about once every two seconds. A key held for a long time is therefore picked up to a couple
  of seconds after its release. Many callers queueing for a key that changes hands quickly all stay at the fast rate.
- **Not fair.** There is no queue. A caller that releases and asks again straight away usually beats the waiters. A
  waiter that has slowed down behind a long-held key can also lose it to a caller that happens to ask right after the
  release, and then waits for that holder in turn.
- **Not reentrant.** Asking for a key you already hold resolves to `null`.
- **The lease does not keep the process alive.** Its timers are unref'd, like `AbortSignal.timeout()`. Waiting on
  `held.signal` alone, with no other work in flight, lets Node.js exit.

The reasoning behind these choices is in [docs/design.md](docs/design.md).

## Development

```sh
pnpm install
pnpm test               # unit tests
pnpm db:start           # DynamoDB Local in Docker
pnpm test:integration   # tests against it, including a contention test
pnpm db:stop
```

### End-to-end tests on AWS

`e2e/` holds a suite that runs the built library on real Lambda functions (Node.js 22 and 24) against a real table,
with only `dynamodb:UpdateItem` granted on it. It checks mutual exclusion under contention and the cases a local test
cannot reach: an invocation killed by its timeout, a crashed process, a lease leaked into a reused process, and a
blocked event loop. See [e2e/README.md](e2e/README.md) before running it, since it creates resources in your account.

## License

MIT

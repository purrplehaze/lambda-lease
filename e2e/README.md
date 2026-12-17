# End-to-end tests

These run the built library on real AWS Lambda against a real DynamoDB table. They are not part of CI: run them by
hand before a release, or when changing the DynamoDB conditions or the timing logic.

## What gets created

In the account and region your AWS credentials point to (`AWS_REGION`, default `us-east-1`):

- two on-demand DynamoDB tables: `lambda-lease-e2e-leases` and `lambda-lease-e2e-state`;
- one IAM role, `lambda-lease-e2e`, allowed to write logs, `UpdateItem` on the lease table, and read and write the
  state table;
- three Lambda functions: `lambda-lease-e2e-node22`, `lambda-lease-e2e-node24` and `lambda-lease-e2e-short`.

A full run costs a few cents. Nothing is charged while the resources sit idle, but remove them when you are done.

## Running

The deploy and teardown scripts refuse to run until you name the account, so they cannot touch the wrong one by
accident:

```sh
E2E_ACCOUNT=123456789012 pnpm e2e:deploy
pnpm e2e                      # all scenarios
pnpm e2e crashed signal       # only scenarios whose name contains one of these words
E2E_ACCOUNT=123456789012 pnpm e2e:teardown
```

Use a development account. By default the load scenarios start at most 30 concurrent invocations. `E2E_LOAD=full`
raises that to 300, which counts against the account's Lambda concurrency limit while it runs.

## What is checked

**Edge cases**

- `await using` releases at the end of the block on the Node.js 24 runtime.
- Of many simultaneous callers, exactly one gets a busy key.
- The signal aborts about one second before the Lambda timeout.
- An invocation killed by its timeout frees the key right after its deadline.
- A crashed process frees the key once the ttl has passed.
- Renewal keeps a short lease alive for much longer than its ttl.
- A lease leaked into a reused process is not renewed past the original deadline.
- A blocked event loop loses a renewed lease, and keeps one taken with `renew: false`.

**Mutual exclusion under load**

Every critical section sets a marker that must not exist, updates a counter with a deliberate read, sleep, write, and
does a write guarded by the fencing token. Two holders inside at once would show up as an overlap, a lost counter
update or a rejected token.

**Cost of waiting.** Waiters arrive at a key that is held for 20 seconds. They have to back off to a few writes each
and still take the key within 3 seconds of its release.

**Latency** of taking and releasing uncontended leases, measured inside Lambda. Treat it as an order of magnitude.

## Not covered

- Lambda Managed Instances and durable functions.
- DynamoDB throttling, and more than 300 waiters on one key.

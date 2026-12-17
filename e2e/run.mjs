// Runs the end-to-end scenarios against the functions created by deploy.sh and prints a report.
// Usage: node e2e/run.mjs [scenario-name ...]
// Load sizes are small by default. Set E2E_LOAD=full for the large ones (up to 300 concurrent invocations).
import { randomUUID } from 'node:crypto';
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';

const NAME = 'lambda-lease-e2e';
const region = process.env.AWS_REGION ?? 'us-east-1';
const NODE22 = `${NAME}-node22`;
const NODE24 = `${NAME}-node24`;
const SHORT = `${NAME}-short`;

const full = process.env.E2E_LOAD === 'full';
/** Concurrent invocations per scenario. */
const LOAD = full
  ? { simultaneous: 100, contenders: 50, rounds: 10, waiters: 300, latency: 100 }
  : { simultaneous: 20, contenders: 10, rounds: 5, waiters: 30, latency: 10 };

const lambda = new LambdaClient({
  region,
  maxAttempts: 1,
  requestHandler: { httpsAgent: { maxSockets: 1_000 }, requestTimeout: 90_000 },
});
const dynamo = new DynamoDBClient({ region });
const run = randomUUID().slice(0, 8);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function invoke(fn, payload) {
  const response = await lambda.send(new InvokeCommand({ FunctionName: fn, Payload: JSON.stringify(payload) }));
  const body = JSON.parse(Buffer.from(response.Payload).toString() || 'null');
  return response.FunctionError ? { failed: true, error: body?.errorMessage ?? response.FunctionError } : body;
}

const invokeMany = (count, fn, payload) => Promise.all(Array.from({ length: count }, () => invoke(fn, payload)));

async function readState(pk) {
  const { Item } = await dynamo.send(
    new GetItemCommand({ TableName: `${NAME}-state`, Key: { pk: { S: pk } }, ConsistentRead: true }),
  );
  return Item ? Object.fromEntries(Object.entries(Item).map(([name, value]) => [name, value.N ?? value.S])) : null;
}

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
const summarise = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: percentile(sorted, 50), p95: percentile(sorted, 95), p99: percentile(sorted, 99), max: sorted.at(-1) };
};
const sum = (results, field) => results.reduce((total, result) => total + (result[field] ?? 0), 0);
const between = (value, low, high) => typeof value === 'number' && value >= low && value <= high;

/** Runs `count` contending invocations on one key and checks that nobody was ever inside together. */
async function contention(fn, count, payload) {
  const key = `load-${run}-${randomUUID().slice(0, 6)}`;
  const startedAt = Date.now();
  const results = await invokeMany(count, fn, { scenario: 'contend', key, ...payload });
  const seconds = (Date.now() - startedAt) / 1000;
  const failures = results.filter((result) => result.failed);
  const acquired = sum(results, 'acquired');
  const counter = Number((await readState(`counter#${key}`))?.n ?? 0);
  const details = {
    invocations: count,
    acquired,
    missed: sum(results, 'missed'),
    counter,
    overlaps: sum(results, 'overlaps'),
    staleTokens: sum(results, 'staleTokens'),
    signalAborted: sum(results, 'aborted'),
    failedInvocations: failures.length,
    firstFailure: failures[0]?.error,
    seconds: Number(seconds.toFixed(1)),
    perSecond: Number((acquired / seconds).toFixed(1)),
    runtime: results.find((result) => result.runtime)?.runtime,
  };
  const ok = failures.length === 0 && details.overlaps === 0 && details.staleTokens === 0 && counter === acquired;
  return { ok, details };
}

const scenarios = {
  async 'await using releases and the token grows'() {
    const key = `using-${run}`;
    const result = await invoke(NODE24, { scenario: 'using', key });
    const ok = result.acquired && result.reacquired && result.nextToken === result.token + 1;
    return { ok, details: result };
  },

  async 'only one of many simultaneous callers gets a busy key'() {
    const key = `skip-${run}`;
    const results = await invokeMany(LOAD.simultaneous, NODE24, {
      scenario: 'contend',
      key,
      holdMs: 6_000,
      skipChecks: true,
    });
    const acquired = sum(results, 'acquired');
    const failed = results.filter((result) => result.failed).length;
    const details = { callers: LOAD.simultaneous, acquired, missed: sum(results, 'missed'), failed };
    return { ok: acquired === 1 && failed === 0, details };
  },

  async 'signal aborts one second before the Lambda timeout'() {
    const result = await invoke(SHORT, { scenario: 'signal', key: `signal-${run}` });
    const ok = result.reason === 'TimeoutError' && between(result.remainingMs, 700, 1_100);
    return { ok, details: result };
  },

  async 'a timed-out invocation frees the key right after its deadline'() {
    const key = `hang-${run}`;
    const [hung, probe] = await Promise.all([
      invoke(SHORT, { scenario: 'hang', key }),
      sleep(1_500).then(() => invoke(NODE24, { scenario: 'probe', key, forMs: 15_000 })),
    ]);
    const state = await readState(`hang#${key}`);
    const afterDeadlineMs = probe.acquiredAt - Number(state?.deadline);
    const ok = hung.failed === true && between(afterDeadlineMs, 300, 1_500);
    return { ok, details: { invocation: hung.error, afterDeadlineMs, probeAttempts: probe.attempts } };
  },

  async 'a crashed invocation frees the key after the ttl'() {
    const key = `crash-${run}`;
    const ttlMs = 3_000;
    const [crashed, probe] = await Promise.all([
      invoke(NODE24, { scenario: 'crash', key, ttlMs, afterMs: 1_000 }),
      sleep(500).then(() => invoke(NODE24, { scenario: 'probe', key, forMs: 12_000 })),
    ]);
    const state = await readState(`crash#${key}`);
    const afterAcquireMs = probe.acquiredAt - Number(state?.acquiredAt);
    // The last renewal lands up to 1 s in, so the key frees between ttl and ttl + 1 s, plus skew and polling.
    const ok = crashed.failed === true && between(afterAcquireMs, ttlMs + 300, ttlMs + 2_500);
    return { ok, details: { invocation: crashed.error, afterAcquireMs, ttlMs } };
  },

  async 'renewal keeps a 3 s lease for 20 s'() {
    const key = `hold-${run}`;
    const [held, probe] = await Promise.all([
      invoke(NODE24, { scenario: 'hold', key, holdMs: 20_000, ttlMs: 3_000 }),
      sleep(1_500).then(() => invoke(NODE24, { scenario: 'probe', key, forMs: 17_000 })),
    ]);
    const ok = held.acquired && held.aborted === false && probe.acquiredAt === null;
    return { ok, details: { aborted: held.aborted, stolenBy: probe.acquiredAt, probeAttempts: probe.attempts } };
  },

  async 'a leaked lease is not renewed past the invocation deadline'() {
    const key = `leak-${run}`;
    const leaked = await invoke(SHORT, { scenario: 'leak', key });
    const instances = new Set();
    let acquiredAt = null;
    const giveUpAt = Date.now() + 20_000;
    while (acquiredAt === null && Date.now() < giveUpAt) {
      const probe = await invoke(SHORT, { scenario: 'probe', key, forMs: 3_500 });
      instances.add(probe.instanceId);
      acquiredAt = probe.acquiredAt ?? null;
    }
    const afterDeadlineMs = acquiredAt === null ? null : acquiredAt - leaked.deadline;
    return {
      ok: leaked.acquired && between(afterDeadlineMs, 300, 1_500),
      details: { afterDeadlineMs, sameWarmProcessProbed: instances.has(leaked.instanceId) },
    };
  },

  async 'a blocked event loop loses a renewed lease'() {
    const key = `spin-${run}`;
    const [spun, probe] = await Promise.all([
      invoke(NODE24, { scenario: 'spin', key, spinMs: 6_000, ttlMs: 3_000 }),
      sleep(1_000).then(() => invoke(NODE24, { scenario: 'probe', key, forMs: 9_000 })),
    ]);
    const takenAfterMs = probe.acquiredAt - spun.acquiredAt;
    const ok = spun.aborted === true && between(takenAfterMs, 3_300, 4_500);
    return { ok, details: { aborted: spun.aborted, reason: spun.reason, takenAfterMs } };
  },

  async 'a blocked event loop keeps a lease taken with renew: false'() {
    const key = `spin-norenew-${run}`;
    const [spun, probe] = await Promise.all([
      invoke(NODE24, { scenario: 'spin', key, spinMs: 6_000, renew: false }),
      sleep(1_000).then(() => invoke(NODE24, { scenario: 'probe', key, forMs: 4_000 })),
    ]);
    const ok = spun.aborted === false && probe.acquiredAt === null;
    return { ok, details: { aborted: spun.aborted, stolenBy: probe.acquiredAt } };
  },

  'load: contention on one key (Node.js 24)': () =>
    contention(NODE24, LOAD.contenders, { rounds: LOAD.rounds, holdMs: 20, waitMs: 55_000 }),

  'load: contention on one key (Node.js 22)': () =>
    contention(NODE22, LOAD.contenders, { rounds: LOAD.rounds, holdMs: 20, waitMs: 55_000 }),

  'load: contention on one key with renew: false': () =>
    contention(NODE24, LOAD.contenders, { rounds: LOAD.rounds, holdMs: 20, waitMs: 55_000, renew: false }),

  'load: many waiters on one key': () => contention(NODE24, LOAD.waiters, { rounds: 1, holdMs: 5, waitMs: 55_000 }),

  async 'load: waiters back off while a holder keeps the key'() {
    const key = `backoff-${run}`;
    const holdMs = 20_000;
    const [held, waiters] = await Promise.all([
      invoke(NODE24, { scenario: 'hold', key, holdMs }),
      sleep(8_000).then(() => invokeMany(LOAD.simultaneous, NODE24, { scenario: 'wait', key, waitMs: 40_000 })),
    ]);
    const failed = waiters.filter((waiter) => waiter.failed).length;
    const missed = waiters.filter((waiter) => !waiter.failed && !waiter.acquired).length;
    const writes = summarise(waiters.map((waiter) => waiter.writes ?? 0));
    const handOverMs = Math.min(...waiters.map((waiter) => waiter.acquiredAt ?? Infinity)) - held.releasedAt;
    // Each waiter is there for about 12 s of the hold, which used to cost about 60 writes.
    const ok = failed === 0 && missed === 0 && writes.p50 <= 20 && between(handOverMs, 0, 3_000);
    return { ok, details: { waiters: waiters.length, writes, handOverMs, missed, failed } };
  },

  async 'latency: uncontended leases'() {
    const results = await invokeMany(LOAD.latency, NODE24, {
      scenario: 'contend',
      key: `latency-${run}`,
      rounds: 30,
      uniqueKeys: true,
      skipChecks: true,
    });
    const failed = results.filter((result) => result.failed).length;
    const acquireMs = results.flatMap((result) => result.acquireMs ?? []);
    const releaseMs = results.flatMap((result) => result.releaseMs ?? []);
    return {
      ok: failed === 0 && sum(results, 'missed') === 0,
      details: { samples: acquireMs.length, acquireMs: summarise(acquireMs), releaseMs: summarise(releaseMs), failed },
    };
  },
};

const wanted = process.argv.slice(2);
const selected = Object.entries(scenarios).filter(
  ([name]) => wanted.length === 0 || wanted.some((word) => name.includes(word)),
);

let failures = 0;
for (const [name, scenario] of selected) {
  const startedAt = Date.now();
  let outcome;
  try {
    outcome = await scenario();
  } catch (error) {
    outcome = { ok: false, details: { error: String(error) } };
  }
  if (!outcome.ok) failures++;
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`${outcome.ok ? 'PASS' : 'FAIL'}  ${name}  (${seconds}s)`);
  console.log(`      ${JSON.stringify(outcome.details)}`);
}
console.log(`\n${selected.length - failures} of ${selected.length} scenarios passed`);
process.exit(failures === 0 ? 0 : 1);

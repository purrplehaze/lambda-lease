import {
  DeleteItemCommand,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { createLease } from './lambda-lease/index.js';

const client = new DynamoDBClient({});
const lease = createLease({ table: process.env.LEASE_TABLE, client });
const STATE = process.env.STATE_TABLE;

let leaseWrites = 0;
client.middlewareStack.add(
  (next) => (args) => {
    if (args.input.TableName === process.env.LEASE_TABLE) leaseWrites++;
    return next(args);
  },
  { step: 'initialize' },
);
const instanceId = Math.random().toString(36).slice(2, 10);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isConditionFailure = (error) => error?.name === 'ConditionalCheckFailedException';
const leaseOptions = ({ waitMs, ttlMs, renew }, context) => ({
  context,
  ...(waitMs === undefined ? {} : { waitMs }),
  ...(ttlMs === undefined ? {} : { ttlMs }),
  ...(renew === undefined ? {} : { renew }),
});

/**
 * The work done while holding the lease. Each check fails only if two holders are inside at once:
 * a marker that must not exist yet, a counter updated with a deliberate read-sleep-write, and a fenced write.
 */
async function criticalSection(key, token, holdMs) {
  const problems = { overlaps: 0, staleTokens: 0 };
  const marker = { TableName: STATE, Key: { pk: { S: `inside#${key}` } } };

  try {
    await client.send(
      new PutItemCommand({
        TableName: STATE,
        Item: { pk: { S: `inside#${key}` }, by: { S: instanceId } },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
  } catch (error) {
    if (!isConditionFailure(error)) throw error;
    problems.overlaps++;
  }

  const counterKey = { pk: { S: `counter#${key}` } };
  const { Item } = await client.send(new GetItemCommand({ TableName: STATE, Key: counterKey, ConsistentRead: true }));
  await sleep(holdMs);
  const next = Number(Item?.n?.N ?? 0) + 1;
  await client.send(new PutItemCommand({ TableName: STATE, Item: { ...counterKey, n: { N: String(next) } } }));

  try {
    await client.send(
      new UpdateItemCommand({
        TableName: STATE,
        Key: { pk: { S: `fence#${key}` } },
        UpdateExpression: 'SET leaseToken = :token',
        ConditionExpression: 'attribute_not_exists(leaseToken) OR leaseToken < :token',
        ExpressionAttributeValues: { ':token': { N: String(token) } },
      }),
    );
  } catch (error) {
    if (!isConditionFailure(error)) throw error;
    problems.staleTokens++;
  }

  await client.send(new DeleteItemCommand(marker));
  return problems;
}

async function contend(event, context) {
  const { key, rounds = 1, holdMs = 0 } = event;
  const stats = { acquired: 0, missed: 0, overlaps: 0, staleTokens: 0, aborted: 0, acquireMs: [], releaseMs: [] };

  for (let round = 0; round < rounds; round++) {
    const roundKey = event.uniqueKeys ? `${key}#${instanceId}#${round}` : key;
    const startedAt = performance.now();
    const held = await lease(roundKey, leaseOptions(event, context));
    stats.acquireMs.push(Math.round(performance.now() - startedAt));
    if (!held) {
      stats.missed++;
      continue;
    }

    try {
      stats.acquired++;
      if (!event.skipChecks) {
        const problems = await criticalSection(roundKey, held.token, holdMs);
        stats.overlaps += problems.overlaps;
        stats.staleTokens += problems.staleTokens;
      } else {
        await sleep(holdMs);
      }
      if (held.signal.aborted) stats.aborted++;
    } finally {
      const releasingAt = performance.now();
      await held.release();
      stats.releaseMs.push(Math.round(performance.now() - releasingAt));
    }
  }
  return stats;
}

/** Tries to take the key over and over, and reports when it first succeeded. */
async function probe(event, context) {
  const giveUpAt = Date.now() + event.forMs;
  let attempts = 0;
  while (Date.now() < giveUpAt) {
    attempts++;
    const held = await lease(event.key, { context, renew: false });
    if (held) {
      const acquiredAt = Date.now();
      await held.release();
      return { acquiredAt, attempts };
    }
    await sleep(100);
  }
  return { acquiredAt: null, attempts };
}

/** Waits for the key and reports how many writes the wait took. */
async function wait(event, context) {
  const writesBefore = leaseWrites;
  const held = await lease(event.key, leaseOptions(event, context));
  const result = { acquired: held !== null, acquiredAt: held ? Date.now() : null, writes: leaseWrites - writesBefore };
  await held?.release();
  return result;
}

async function hold(event, context) {
  const held = await lease(event.key, leaseOptions(event, context));
  if (!held) return { acquired: false };
  const acquiredAt = Date.now();
  await sleep(event.holdMs);
  const result = { acquired: true, acquiredAt, aborted: held.signal.aborted, reason: held.signal.reason?.name };
  await held.release();
  return { ...result, releasedAt: Date.now() };
}

/** Holds the lease and never returns, so Lambda kills the invocation at its timeout. */
async function hang(event, context) {
  const held = await lease(event.key, leaseOptions(event, context));
  if (!held) return { acquired: false };
  await client.send(
    new PutItemCommand({
      TableName: STATE,
      Item: {
        pk: { S: `hang#${event.key}` },
        acquiredAt: { N: String(Date.now()) },
        deadline: { N: String(Date.now() + context.getRemainingTimeInMillis()) },
      },
    }),
  );
  setInterval(() => {}, 1_000);
  await new Promise(() => {});
}

async function crash(event, context) {
  const held = await lease(event.key, leaseOptions(event, context));
  if (!held) return { acquired: false };
  await client.send(
    new PutItemCommand({
      TableName: STATE,
      Item: { pk: { S: `crash#${event.key}` }, acquiredAt: { N: String(Date.now()) } },
    }),
  );
  await sleep(event.afterMs ?? 1_000);
  process.exit(1);
}

/** Waits for the signal and reports how much invocation time was left when it fired. */
async function signal(event, context) {
  const held = await lease(event.key, leaseOptions(event, context));
  if (!held) return { acquired: false };
  // The lease's timers do not keep the process alive, the same as AbortSignal.timeout. Real work would.
  const busy = setInterval(() => {}, 1_000);
  await new Promise((resolve) => held.signal.addEventListener('abort', resolve, { once: true }));
  clearInterval(busy);
  const result = { acquired: true, reason: held.signal.reason?.name, remainingMs: context.getRemainingTimeInMillis() };
  await held.release();
  return result;
}

/** Takes a lease and returns without releasing it. */
async function leak(event, context) {
  const held = await lease(event.key, leaseOptions(event, context));
  return { acquired: held !== null, instanceId, deadline: Date.now() + context.getRemainingTimeInMillis() };
}

/** Blocks the event loop while holding the lease, so no timer can run. */
async function spin(event, context) {
  const held = await lease(event.key, leaseOptions(event, context));
  if (!held) return { acquired: false };
  const acquiredAt = Date.now();
  while (Date.now() - acquiredAt < event.spinMs) Math.sqrt(Math.random());
  await sleep(50);
  const result = { acquired: true, acquiredAt, aborted: held.signal.aborted, reason: held.signal.reason?.reason };
  await held.release();
  return result;
}

async function usingSyntax(event, context) {
  const { run } = await import('./using.mjs');
  return run(lease, event, context);
}

const scenarios = { contend, probe, wait, hold, hang, crash, signal, leak, spin, using: usingSyntax };

export const handler = async (event, context) => {
  const scenario = scenarios[event.scenario];
  if (!scenario) throw new Error(`unknown scenario: ${event.scenario}`);
  return { instanceId, runtime: process.version, ...(await scenario(event, context)) };
};

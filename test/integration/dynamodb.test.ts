import { randomUUID } from 'node:crypto';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  GetItemCommand,
  UpdateItemCommand,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DynamoStore } from '../../src/dynamo-store.js';
import { createLease } from '../../src/index.js';

const connection = {
  endpoint: process.env.DYNAMODB_ENDPOINT ?? 'http://localhost:8000',
  region: 'local',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
};
const client = new DynamoDBClient(connection);
const table = `leases-${randomUUID()}`;

// In CI the database container can still be starting when the tests begin.
const whenDatabaseIsUp = async <T>(action: () => Promise<T>): Promise<T> => {
  const giveUpAt = Date.now() + 20_000;
  for (;;) {
    try {
      return await action();
    } catch (error) {
      const refused = error instanceof Error && /ECONNREFUSED|ECONNRESET|socket hang up/.test(`${error.message}`);
      if (!refused || Date.now() > giveUpAt) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
};

beforeAll(async () => {
  await whenDatabaseIsUp(() =>
    client.send(
      new CreateTableCommand({
        TableName: table,
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
      }),
    ),
  );
  await waitUntilTableExists({ client, maxWaitTime: 20, minDelay: 1 }, { TableName: table });
});

afterAll(async () => {
  await client.send(new DeleteTableCommand({ TableName: table }));
  client.destroy();
});

const inOneSecond = () => Date.now() + 1_000;

describe('DynamoStore', () => {
  const store = new DynamoStore(client, table);
  const claim = (key: string, owner: string) =>
    store.acquire({ key, owner, freeBefore: Date.now(), expiresAt: Date.now() + 60_000, acquiredAt: Date.now() });

  it('lets exactly one owner hold a key', async () => {
    const key = randomUUID();

    expect(await claim(key, 'a')).toEqual({ acquired: true, token: 1 });
    expect(await claim(key, 'b')).toMatchObject({ acquired: false });
  });

  it('tells a refused owner about the lease that is in the way', async () => {
    const key = randomUUID();
    const expiresAt = Date.now() + 60_000;
    await store.acquire({ key, owner: 'a', freeBefore: 0, expiresAt, acquiredAt: 1_234 });

    const refused = await store.acquire({
      key,
      owner: 'b',
      freeBefore: 0,
      expiresAt: expiresAt + 1,
      acquiredAt: 5_678,
    });

    expect(refused).toEqual({ acquired: false, holder: { token: 1, expiresAt, acquiredAt: 1_234 } });
  });

  it('reports a holder written by a version that did not record when it took the key', async () => {
    const key = randomUUID();
    await client.send(
      new UpdateItemCommand({
        TableName: table,
        Key: { pk: { S: key } },
        UpdateExpression: 'SET #owner = :owner, expiresAt = :expiresAt ADD #token :one',
        ExpressionAttributeNames: { '#owner': 'owner', '#token': 'token' },
        ExpressionAttributeValues: { ':owner': { S: 'a' }, ':expiresAt': { N: '9999999999999' }, ':one': { N: '1' } },
      }),
    );

    expect(await claim(key, 'b')).toEqual({
      acquired: false,
      holder: { token: 1, expiresAt: 9999999999999, acquiredAt: undefined },
    });
  });

  it('keeps the token growing across releases', async () => {
    const key = randomUUID();

    await claim(key, 'a');
    await store.release(key, 'a');

    expect(await claim(key, 'b')).toEqual({ acquired: true, token: 2 });
  });

  it('gives an expired lease to the next owner', async () => {
    const key = randomUUID();
    await store.acquire({ key, owner: 'a', freeBefore: Date.now(), expiresAt: Date.now() - 1, acquiredAt: Date.now() });

    expect(await claim(key, 'b')).toEqual({ acquired: true, token: 2 });
  });

  it('accepts a repeated request from the current owner', async () => {
    const key = randomUUID();
    await claim(key, 'a');

    expect(await claim(key, 'a')).toMatchObject({ acquired: true });
  });

  it('renews only for the current owner', async () => {
    const key = randomUUID();
    await claim(key, 'a');

    expect(await store.renew(key, 'a', inOneSecond())).toBe(true);
    expect(await store.renew(key, 'b', inOneSecond())).toBe(false);
  });

  it('ignores a release from someone who is not the owner', async () => {
    const key = randomUUID();
    await claim(key, 'a');

    await store.release(key, 'b');

    expect(await claim(key, 'c')).toMatchObject({ acquired: false });
  });

  it('writes a purge time for the DynamoDB TTL', async () => {
    const key = randomUUID();
    await claim(key, 'a');

    const { Item } = await client.send(new GetItemCommand({ TableName: table, Key: { pk: { S: key } } }));

    expect(Number(Item?.purgeAt?.N)).toBeGreaterThan(Date.now() / 1000);
  });
});

describe('waiting', () => {
  const store = new DynamoStore(client, table);

  /** A client that counts the requests it sends. */
  const countingClient = () => {
    const counted = new DynamoDBClient(connection);
    const count = { requests: 0 };
    counted.middlewareStack.add(
      (next) => (args) => {
        count.requests++;
        return next(args);
      },
      { step: 'initialize' },
    );
    return { counted, count };
  };

  it('spends few writes on a key its holder has had for a long time', async () => {
    const key = randomUUID();
    const tenMinutesAgo = Date.now() - 600_000;
    await store.acquire({ key, owner: 'a', freeBefore: 0, expiresAt: Date.now() + 60_000, acquiredAt: tenMinutesAgo });
    const { counted, count } = countingClient();

    const held = await createLease({ table, client: counted })(key, { waitMs: 3_000 });

    expect(held).toBeNull();
    // One attempt at the start, one at the end, and a pause of 1 to 3 s in between. It used to take about 15.
    expect(count.requests).toBeLessThanOrEqual(4);
    counted.destroy();
  });

  it('still gets a key that is released while the waiter has backed off', async () => {
    const key = randomUUID();
    const tenMinutesAgo = Date.now() - 600_000;
    await store.acquire({ key, owner: 'a', freeBefore: 0, expiresAt: Date.now() + 60_000, acquiredAt: tenMinutesAgo });

    const waiting = createLease({ table, client })(key, { waitMs: 10_000 });
    await store.release(key, 'a');
    await using held = await waiting;

    expect(held?.token).toBe(2);
  });
});

describe('contention', () => {
  it('never lets two workers hold the same lease at once', async () => {
    const lease = createLease({ table, client });
    const key = randomUUID();
    const workers = 20;
    const roundsPerWorker = 5;
    let inside = 0;
    let overlaps = 0;
    const tokens: number[] = [];

    const work = async () => {
      for (let round = 0; round < roundsPerWorker; round++) {
        await using held = await lease(key, { waitMs: 25_000 });
        if (!held) throw new Error('worker could not get the lease in time');

        inside++;
        if (inside > 1) overlaps++;
        tokens.push(held.token);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inside--;
      }
    };

    await Promise.all(Array.from({ length: workers }, work));

    expect(overlaps).toBe(0);
    expect(tokens).toHaveLength(workers * roundsPerWorker);
    expect(tokens).toEqual([...tokens].sort((a, b) => a - b));
    expect(new Set(tokens).size).toBe(tokens.length);
  });
});

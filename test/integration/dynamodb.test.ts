import { randomUUID } from 'node:crypto';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  GetItemCommand,
  UpdateItemCommand,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DynamoStore } from '../../src/dynamo-store.js';
import { createLease } from '../../src/index.js';

const client = new DynamoDBClient({
  endpoint: process.env.DYNAMODB_ENDPOINT ?? 'http://localhost:8000',
  region: 'local',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});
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

    expect(refused).toEqual({ acquired: false, holder: { expiresAt, acquiredAt: 1_234 } });
  });

  it('does not take the age of an earlier holder for that of one that did not record its own', async () => {
    const key = randomUUID();
    await store.acquire({ key, owner: 'a', freeBefore: 0, expiresAt: Date.now() + 60_000, acquiredAt: 1_234 });
    await store.release(key, 'a');
    // The acquiring write of 0.2.0, which knows nothing about `acquiredAt`.
    await client.send(
      new UpdateItemCommand({
        TableName: table,
        Key: { pk: { S: key } },
        UpdateExpression: 'SET #owner = :owner, expiresAt = :expiresAt ADD #token :one',
        ExpressionAttributeNames: { '#owner': 'owner', '#token': 'token' },
        ExpressionAttributeValues: { ':owner': { S: 'old' }, ':expiresAt': { N: '9999999999999' }, ':one': { N: '1' } },
      }),
    );

    expect(await claim(key, 'b')).toEqual({
      acquired: false,
      holder: { expiresAt: 9999999999999, acquiredAt: undefined },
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
  const lease = createLease({ table, client });

  const heldForTenMinutes = async () => {
    const key = randomUUID();
    const now = Date.now();
    await store.acquire({ key, owner: 'a', freeBefore: 0, expiresAt: now + 60_000, acquiredAt: now - 600_000 });
    return key;
  };

  it('spends few writes on a key its holder has had for a long time', async () => {
    const key = await heldForTenMinutes();
    const send = vi.spyOn(client, 'send');

    const held = await lease(key, { waitMs: 1_000 });
    const requests = send.mock.calls.length;
    send.mockRestore();

    expect(held).toBeNull();
    // One attempt at the start and one at the end: the pause is 1 to 3 s. It used to take about 5.
    expect(requests).toBe(2);
  });

  it('still gets a key that is released while the waiter has backed off', async () => {
    const key = await heldForTenMinutes();

    const waiting = lease(key, { waitMs: 10_000 });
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

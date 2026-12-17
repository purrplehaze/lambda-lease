import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { describe, expect, it } from 'vitest';
import { DynamoStore } from '../../src/dynamo-store.js';

const storeThatFailsWith = (error: Error) => {
  const client = { send: () => Promise.reject(error) } as unknown as DynamoDBClient;
  return new DynamoStore(client, 'leases');
};

// What a failed condition looks like when it comes from a different copy of the AWS SDK: same name, other class.
const foreignConditionFailure = () =>
  Object.assign(new Error('The conditional request failed'), {
    name: 'ConditionalCheckFailedException',
  });

const request = { key: 'job', owner: 'a', freeBefore: 0, expiresAt: 1, acquiredAt: 0 };

describe('a failed condition from another copy of the SDK', () => {
  it('means the key is busy when acquiring', async () => {
    const store = storeThatFailsWith(foreignConditionFailure());

    expect(await store.acquire(request)).toStrictEqual({ acquired: false, holder: undefined });
  });

  it('reports the holder that DynamoDB returns with the failure', async () => {
    const Item = {
      token: { N: '7' },
      expiresAt: { N: '5000' },
      acquiredAt: { N: '1000' },
      acquiredBy: { S: 'b' },
      owner: { S: 'b' },
    };
    const store = storeThatFailsWith(Object.assign(foreignConditionFailure(), { Item }));

    expect(await store.acquire(request)).toEqual({
      acquired: false,
      holder: { expiresAt: 5000, acquiredAt: 1000 },
    });
  });

  it('ignores an age that was written by an earlier holder', async () => {
    const Item = { expiresAt: { N: '5000' }, acquiredAt: { N: '1000' }, acquiredBy: { S: 'a' }, owner: { S: 'b' } };
    const store = storeThatFailsWith(Object.assign(foreignConditionFailure(), { Item }));

    expect(await store.acquire(request)).toEqual({
      acquired: false,
      holder: { expiresAt: 5000, acquiredAt: undefined },
    });
  });

  it('means the lease is gone when renewing', async () => {
    const store = storeThatFailsWith(foreignConditionFailure());

    expect(await store.renew('job', 'a', 1)).toBe(false);
  });

  it('is ignored when releasing', async () => {
    const store = storeThatFailsWith(foreignConditionFailure());

    await expect(store.release('job', 'a')).resolves.toBeUndefined();
  });
});

describe('any other error', () => {
  const failure = new Error('Requested resource not found');

  it('is passed on when acquiring', async () => {
    await expect(storeThatFailsWith(failure).acquire(request)).rejects.toBe(failure);
  });

  it('is passed on when renewing', async () => {
    await expect(storeThatFailsWith(failure).renew('job', 'a', 1)).rejects.toBe(failure);
  });

  it('is passed on when releasing', async () => {
    await expect(storeThatFailsWith(failure).release('job', 'a')).rejects.toBe(failure);
  });
});

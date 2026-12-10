import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoStore } from './dynamo-store.js';
import { assertTtl, createLeaseFunction, DEFAULT_TTL_MS } from './lease.js';
import type { Store } from './store.js';
import type { LeaseConfig, LeaseFunction } from './types.js';

export { LeaseLostError, type LeaseLostReason } from './errors.js';
export type { InvocationContext, Lease, LeaseConfig, LeaseFunction, LeaseOptions, RunResult } from './types.js';

export function createLease(config: LeaseConfig): LeaseFunction {
  if (typeof config?.table !== 'string' || config.table.length === 0) {
    throw new TypeError('createLease needs a table name');
  }
  const ttlMs = config.ttlMs ?? DEFAULT_TTL_MS;
  assertTtl(ttlMs);

  let store: Store | undefined;
  const getStore = () => {
    store ??= new DynamoStore(config.client ?? new DynamoDBClient({}), config.table);
    return store;
  };

  return createLeaseFunction(getStore, { ttlMs, renew: config.renew ?? true, prefix: config.prefix ?? '' });
}

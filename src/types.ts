import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';

/** The part of the Lambda context this library reads. The real `Context` object satisfies it. */
export interface InvocationContext {
  getRemainingTimeInMillis(): number;
}

export interface LeaseConfig {
  /** DynamoDB table with a string partition key named `pk`. */
  table: string;
  /** Reuse an existing client. A default one is created on first use otherwise. */
  client?: DynamoDBClient;
  /** How long a lease survives without renewal. Default 10 000. */
  ttlMs?: number;
  /** Renew the lease in the background while it is held. Default true. */
  renew?: boolean;
  /** Prepended to every key, so several apps can share one table. */
  prefix?: string;
}

export interface LeaseOptions {
  /** Lambda context. Bounds the lease by the invocation's remaining time. */
  context?: InvocationContext;
  /** How long to wait for a busy lease. Default 0: return null straight away. */
  waitMs?: number;
  /**
   * Cancels the call when it aborts: the promise rejects with the signal's reason.
   * A lease that is already held is not affected.
   */
  signal?: AbortSignal;
  /** Overrides the configured `ttlMs` for this call. */
  ttlMs?: number;
  /** Overrides the configured `renew` for this call. */
  renew?: boolean;
}

export interface Lease extends AsyncDisposable {
  readonly key: string;
  /** Grows with every acquisition of this key. Use it to guard writes against a stale holder. */
  readonly token: number;
  /** Aborts when the lease is lost or the invocation is about to time out. */
  readonly signal: AbortSignal;
  /** Gives the lease up. Never throws, and calling it again is a no-op. */
  release(): Promise<void>;
}

export type RunResult<T> = { acquired: true; value: T } | { acquired: false };

export interface LeaseFunction {
  /** Resolves to the lease, or to null when someone else holds it. */
  (key: string, options?: LeaseOptions): Promise<Lease | null>;
  /** Runs `fn` while holding the lease and releases it afterwards. */
  run<T>(key: string, fn: (lease: Lease) => T | Promise<T>): Promise<RunResult<T>>;
  run<T>(key: string, options: LeaseOptions, fn: (lease: Lease) => T | Promise<T>): Promise<RunResult<T>>;
}

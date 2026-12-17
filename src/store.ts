export interface AcquireRequest {
  key: string;
  owner: string;
  /** A lease whose expiry is before this instant is considered free. */
  freeBefore: number;
  expiresAt: number;
  /** The caller's clock at the time of the attempt. Stored with the lease so waiters can tell how old it is. */
  acquiredAt: number;
}

/** The lease that stood in the way of a failed attempt. */
export interface Holder {
  token: number;
  expiresAt: number;
  /** Unknown for a lease written by a version that did not record it. */
  acquiredAt: number | undefined;
}

/** `holder` is undefined when the store cannot tell who has the key. */
export type AcquireResult = { acquired: true; token: number } | { acquired: false; holder: Holder | undefined };

/** Storage contract. Every operation must be atomic. */
export interface Store {
  acquire(request: AcquireRequest): Promise<AcquireResult>;
  /** Resolves to false when `owner` no longer holds the lease. */
  renew(key: string, owner: string, expiresAt: number): Promise<boolean>;
  /** A no-op when `owner` no longer holds the lease. */
  release(key: string, owner: string): Promise<void>;
}

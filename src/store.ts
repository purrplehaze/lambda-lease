export interface AcquireRequest {
  key: string;
  owner: string;
  /** A lease whose expiry is before this instant is considered free. */
  freeBefore: number;
  expiresAt: number;
}

export type AcquireResult = { acquired: true; token: number } | { acquired: false };

/** Storage contract. Every operation must be atomic. */
export interface Store {
  acquire(request: AcquireRequest): Promise<AcquireResult>;
  /** Resolves to false when `owner` no longer holds the lease. */
  renew(key: string, owner: string, expiresAt: number): Promise<boolean>;
  /** A no-op when `owner` no longer holds the lease. */
  release(key: string, owner: string): Promise<void>;
}

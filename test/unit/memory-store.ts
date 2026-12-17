import type { AcquireRequest, AcquireResult, Store } from '../../src/store.js';

interface Item {
  owner?: string;
  token: number;
  expiresAt: number;
  acquiredAt?: number;
}

/** In-memory stand-in for the DynamoDB store, with the same conditions. */
export class MemoryStore implements Store {
  readonly items = new Map<string, Item>();
  failRenewals = false;
  failReleases = false;
  /** Behave like a store that cannot say who holds a busy key. */
  hideHolder = false;
  /** Behave like a lease written by a version that did not record when it was taken. */
  omitAcquiredAt = false;
  /** Called while an acquire request is "on the wire", before it takes effect. */
  duringAcquire: (() => void) | undefined;

  async acquire({ key, owner, freeBefore, expiresAt, acquiredAt }: AcquireRequest): Promise<AcquireResult> {
    this.duringAcquire?.();
    const item = this.items.get(key);
    if (item?.owner && item.expiresAt >= freeBefore && item.owner !== owner) return this.#busy(item);

    const token = (item?.token ?? 0) + 1;
    this.items.set(key, { owner, token, expiresAt, ...(this.omitAcquiredAt ? {} : { acquiredAt }) });
    return { acquired: true, token };
  }

  #busy({ token, expiresAt, acquiredAt }: Item): AcquireResult {
    return { acquired: false, holder: this.hideHolder ? undefined : { token, expiresAt, acquiredAt } };
  }

  async renew(key: string, owner: string, expiresAt: number): Promise<boolean> {
    if (this.failRenewals) throw new Error('store unavailable');
    const item = this.items.get(key);
    if (item?.owner !== owner) return false;
    item.expiresAt = expiresAt;
    return true;
  }

  async release(key: string, owner: string): Promise<void> {
    if (this.failReleases) throw new Error('store unavailable');
    const item = this.items.get(key);
    if (item?.owner === owner) delete item.owner;
  }

  /** Simulates another holder taking the lease over. */
  steal(key: string): void {
    const item = this.items.get(key);
    if (item) item.owner = 'someone-else';
  }
}

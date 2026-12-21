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
  /** Called while an acquire request is "on the wire", before it takes effect. */
  duringAcquire: (() => void) | undefined;

  async acquire({ key, owner, freeBefore, expiresAt, acquiredAt }: AcquireRequest): Promise<AcquireResult> {
    this.duringAcquire?.();
    const item = this.items.get(key);
    const free = !item?.owner || item.expiresAt < freeBefore || item.owner === owner;
    if (!free) return this.#busy(item);

    const token = (item?.token ?? 0) + 1;
    this.items.set(key, { owner, token, expiresAt, acquiredAt });
    return { acquired: true, token };
  }

  #busy({ expiresAt, acquiredAt }: Item): AcquireResult {
    return { acquired: false, holder: this.hideHolder ? undefined : { expiresAt, acquiredAt } };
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

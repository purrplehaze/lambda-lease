export type LeaseLostReason = 'expired' | 'taken';

/** Abort reason of `lease.signal` when the lease stops being yours before you released it. */
export class LeaseLostError extends Error {
  override readonly name = 'LeaseLostError';
  readonly key: string;
  readonly reason: LeaseLostReason;

  constructor(key: string, reason: LeaseLostReason) {
    super(`Lease "${key}" was lost: ${reason === 'taken' ? 'another holder took it' : 'it expired before renewal'}`);
    this.key = key;
    this.reason = reason;
  }
}

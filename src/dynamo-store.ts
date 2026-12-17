import { type AttributeValue, type DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import type { AcquireRequest, AcquireResult, Holder, Store } from './store.js';

// Released items stay in the table so the token keeps growing. DynamoDB's TTL removes them once they have been idle
// this long, and the token of a removed key starts again from 1.
const PURGE_AFTER_SECONDS = 30 * 24 * 60 * 60;

const NAMES = {
  '#owner': 'owner',
  '#token': 'token',
  '#expiresAt': 'expiresAt',
  '#acquiredAt': 'acquiredAt',
  '#acquiredBy': 'acquiredBy',
  '#purgeAt': 'purgeAt',
};

const purgeAt = (expiresAt: number) => String(Math.floor(expiresAt / 1000) + PURGE_AFTER_SECONDS);

// Matched by name: the caller's client can come from another copy of the SDK than the one resolved here, and then
// `instanceof` is false for the very same error.
const isConditionFailure = (error: unknown) =>
  error instanceof Error && error.name === 'ConditionalCheckFailedException';

const numberIn = (value: AttributeValue | undefined) => (value?.N === undefined ? undefined : Number(value.N));

/** Reads the item DynamoDB attaches to a failed condition when asked to. */
function holderFrom(error: unknown): Holder | undefined {
  const item = (error as { Item?: Record<string, AttributeValue> }).Item;
  const expiresAt = numberIn(item?.expiresAt);
  if (expiresAt === undefined) return undefined;
  // A holder on a version that does not write `acquiredAt` leaves the previous holder's value on the item.
  const ownAge = item?.acquiredBy?.S !== undefined && item.acquiredBy.S === item.owner?.S;
  return { expiresAt, acquiredAt: ownAge ? numberIn(item?.acquiredAt) : undefined };
}

export class DynamoStore implements Store {
  readonly #client: DynamoDBClient;
  readonly #table: string;

  constructor(client: DynamoDBClient, table: string) {
    this.#client = client;
    this.#table = table;
  }

  async acquire({ key, owner, freeBefore, expiresAt, acquiredAt }: AcquireRequest): Promise<AcquireResult> {
    try {
      const { Attributes } = await this.#client.send(
        new UpdateItemCommand({
          TableName: this.#table,
          Key: { pk: { S: key } },
          UpdateExpression:
            'SET #owner = :owner, #expiresAt = :expiresAt, #acquiredAt = :acquiredAt, #acquiredBy = :owner, ' +
            '#purgeAt = :purgeAt ADD #token :one',
          // The owner clause makes a retried request succeed when the first attempt landed but its response was lost.
          ConditionExpression: 'attribute_not_exists(#owner) OR #expiresAt < :freeBefore OR #owner = :owner',
          ExpressionAttributeNames: NAMES,
          ExpressionAttributeValues: {
            ':owner': { S: owner },
            ':expiresAt': { N: String(expiresAt) },
            ':acquiredAt': { N: String(acquiredAt) },
            ':purgeAt': { N: purgeAt(expiresAt) },
            ':freeBefore': { N: String(freeBefore) },
            ':one': { N: '1' },
          },
          ReturnValues: 'UPDATED_NEW',
          // Costs no extra capacity, and tells a waiter how long it can stay away.
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }),
      );
      return { acquired: true, token: Number(Attributes?.token?.N) };
    } catch (error) {
      if (isConditionFailure(error)) return { acquired: false, holder: holderFrom(error) };
      throw error;
    }
  }

  async renew(key: string, owner: string, expiresAt: number): Promise<boolean> {
    try {
      await this.#client.send(
        new UpdateItemCommand({
          TableName: this.#table,
          Key: { pk: { S: key } },
          UpdateExpression: 'SET #expiresAt = :expiresAt, #purgeAt = :purgeAt',
          ConditionExpression: '#owner = :owner',
          ExpressionAttributeNames: { '#owner': 'owner', '#expiresAt': 'expiresAt', '#purgeAt': 'purgeAt' },
          ExpressionAttributeValues: {
            ':owner': { S: owner },
            ':expiresAt': { N: String(expiresAt) },
            ':purgeAt': { N: purgeAt(expiresAt) },
          },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionFailure(error)) return false;
      throw error;
    }
  }

  async release(key: string, owner: string): Promise<void> {
    try {
      await this.#client.send(
        new UpdateItemCommand({
          TableName: this.#table,
          Key: { pk: { S: key } },
          UpdateExpression: 'REMOVE #owner',
          ConditionExpression: '#owner = :owner',
          ExpressionAttributeNames: { '#owner': 'owner' },
          ExpressionAttributeValues: { ':owner': { S: owner } },
        }),
      );
    } catch (error) {
      if (!isConditionFailure(error)) throw error;
    }
  }
}

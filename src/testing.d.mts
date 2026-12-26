import type { InMemoryHost, WriterPort } from './ports/contracts.d.mts';
import type { MemoryStoreUnderTest, RecordStoreUnderTest } from './ports/store-test-kit.d.mts';

export type * from './ports/contracts.d.mts';
export type * from './ports/store-test-kit.d.mts';

export declare function createInMemoryHost(conversationId: string, writer: WriterPort): InMemoryHost;

/** For an app's tests. Calls `createStore` once per rule and rejects with an error naming the first rule the store breaks. */
export declare function testRecordStore(
  createStore: () =>
    | RecordStoreUnderTest
    | MemoryStoreUnderTest
    | Promise<RecordStoreUnderTest | MemoryStoreUnderTest>
): Promise<void>;

import {
  testRecordStore, type MemoryLock, type MemoryRecordStore, type MemoryStoreUnderTest, type RecordStoreUnderTest,
} from '@alysium/rosemary';
import { type WriterPort } from '@alysium/rosemary/core';
import { createInMemoryHost } from '@alysium/rosemary/testing';

export async function checkRecordStores(
  writer: WriterPort,
  ports: Pick<RecordStoreUnderTest, 'checkpoints' | 'scheduler'>,
  createTestChat: () => Promise<string>,
  deleteChat: (conversationId: string) => Promise<void>,
): Promise<void> {
  // The in-memory host already has the ports and revoke() the kit needs.
  await testRecordStore(() => ({ conversationId: 'consumer-chat', ...createInMemoryHost('consumer-chat', writer) }));

  // An app's own store sets up a fresh chat for each rule and ends access its own way.
  await testRecordStore(async () => {
    const conversationId = await createTestChat();
    return { conversationId, ...ports, revoke: () => deleteChat(conversationId) };
  });

  // @ts-expect-error The kit needs revoke() to end access to the chat.
  await testRecordStore(() => ({ conversationId: 'consumer-chat', ...ports }));

  const checkpoints = { install: ports.checkpoints.install };
  // @ts-expect-error The kit loads what it saves, so checkpoints needs load as well as install.
  await testRecordStore(() => ({ conversationId: 'consumer-chat', checkpoints, scheduler: ports.scheduler, revoke() {} }));
}

// The store an app passes to createChatMemory, with its optional lock: the kit checks the default lock when there is none.
export async function checkFrontDoorStore(
  store: MemoryRecordStore,
  lock: MemoryLock,
  createTestChat: () => Promise<string>,
  deleteChat: (conversationId: string) => Promise<void>,
): Promise<void> {
  await testRecordStore(async () => {
    const conversationId = await createTestChat();
    return { conversationId, store, revoke: () => deleteChat(conversationId) };
  });
  const chat: MemoryStoreUnderTest = { conversationId: 'consumer-chat', store, lock, revoke: () => deleteChat('consumer-chat') };
  await testRecordStore(() => chat);

  // @ts-expect-error The kit needs revoke() to end access to the chat.
  await testRecordStore(() => ({ conversationId: 'consumer-chat', store }));
  // @ts-expect-error A plain put answers nothing; the front door's save answers whether it saved.
  await testRecordStore(() => ({ conversationId: 'consumer-chat', store: { get: store.get, save: async () => {} }, revoke() {} }));
}

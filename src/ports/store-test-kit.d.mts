import type {
  CheckpointInstallPort,
  CheckpointReadPort,
  CheckpointSchedulerPort,
} from './contracts.d.mts';
import type { MemoryLock, MemoryRecordStore } from './memory.d.mts';

/** One fresh chat and the record store's ports for it, as `testRecordStore` uses them. */
export interface RecordStoreUnderTest {
  /** A chat the store authorizes, with nothing saved yet (coveredThrough 0). */
  readonly conversationId: string;
  readonly checkpoints: CheckpointReadPort & CheckpointInstallPort;
  readonly scheduler: CheckpointSchedulerPort;
  /** End access to the chat the way the app does: delete it or revoke its access. */
  revoke(): void | Promise<void>;
}

/** One fresh chat and the `store` the app passes to `createChatMemory`, with its `lock` when it passes one. */
export interface MemoryStoreUnderTest {
  /** A chat the store authorizes, with nothing saved yet (coveredThrough 0). */
  readonly conversationId: string;
  /** `get` and a conditional `save`. */
  readonly store: MemoryRecordStore;
  /** Required with store.getHistoryRevision. Edit this chat, invalidating its record and rotating its revision. */
  revise?(): void | Promise<void>;
  /** Without one, the kit checks the front door's default lock. */
  readonly lock?: MemoryLock;
  /** End access to the chat the way the app does: delete it or revoke its access. */
  revoke(): void | Promise<void>;
}

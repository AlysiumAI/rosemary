// The front door's three functions, each declared once in its subpath, and the types an app needs to use them.
export { createChatMemory } from './core.mjs';
export { createModelFacts } from './models.mjs';
export { testRecordStore } from './testing.mjs';

// The settings, the turn and the record job.
export type * from './ports/memory.d.mts';
// The types those settings use: the app's message index (`searchIndex`), the model facts (`models`) and a turn's
// compaction window.
export type {
  ConversationSearchCandidate,
  ConversationSearchPassageRef,
  ConversationSearchPorts,
  ConversationSearchRequest,
  ConversationSearchScope,
  ConversationSearchSource,
  ConversationSearchSourceRequest,
} from './ports/conversation-search.d.mts';
export type { ContinuitySpeaker } from './ports/continuity-record.d.mts';
export type { ModelFactsOptions, ModelFactsResolver, ModelPriceStep } from './ports/model-facts.d.mts';
export type { CompactionWindowReport } from './ports/contracts.d.mts';
// What `testRecordStore` checks.
export type { MemoryStoreUnderTest, RecordStoreUnderTest } from './ports/store-test-kit.d.mts';

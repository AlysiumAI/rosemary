import * as anthropic from '@alysium/rosemary/anthropic';
import * as topLevel from '@alysium/rosemary';
import * as core from '@alysium/rosemary/core';
import * as models from '@alysium/rosemary/models';
import * as posthog from '@alysium/rosemary/posthog';
import * as recall from '@alysium/rosemary/recall';
import * as records from '@alysium/rosemary/records';
import * as testing from '@alysium/rosemary/testing';
import type {
  CheckpointPreparation,
  MemoryHostPortStatus,
  MemoryTurn,
  MemoryTurnPorts,
  TokenEstimatorPort,
} from '@alysium/rosemary/core';
import type {
  ContinuitySpeaker,
  ConversationRecallRequest,
  ConversationSearchPorts,
} from '@alysium/rosemary/recall';
import type { ModelFactsResult, ModelFactsSource } from '@alysium/rosemary/models';
import type { ContinuityFoldInput, ContinuitySnapshot } from '@alysium/rosemary/records';
import type { InMemoryHost, RecordStoreUnderTest, WriterPort, WriterResult } from '@alysium/rosemary/testing';
// The root's types: the settings, the turn and the record job, and the types those settings use. Importing a name the root
// doesn't export fails, so this list is checked as it stands.
import type {
  CompactionOptions, CompactionWindowReport, CompactRequest, CompactResult, ContinuitySpeaker as RootSpeaker,
  ConversationSearchCandidate, ConversationSearchPassageRef, ConversationSearchPorts as RootSearchPorts, ConversationSearchRequest,
  ConversationSearchScope, ConversationSearchSource, ConversationSearchSourceRequest, Memory, MemoryCompactionFailure,
  MemoryCompactionUsage, MemoryCountFailure, MemoryEvent, MemoryGenerate, MemoryGenerateRequest, MemoryGenerateResult, MemoryLock,
  MemoryMessage, MemoryOptions, MemoryRecordMessage, MemoryRecordSave, MemoryRecordStore, MemoryRecordUnused, MemorySavedRecord,
  MemorySearchFailure, MemorySearchInput, MemorySearchResult, MemorySearchSettings, MemorySearchTool, MemorySettings,
  MemoryStoreUnderTest, MemorySummaryCall, MemorySummaryCallReport, MemorySummaryCalls, MemoryTokenCount, MemoryTools,
  MemoryToolSchema, ModelFactsOptions, ModelFactsResolver, ModelPriceStep, PreparedTurn, PrepareTurnRequest,
  RecordStoreUnderTest as RootStoreUnderTest,
} from '@alysium/rosemary';
// The inner doors' types stay in their subpaths.
// @ts-expect-error The planners' types are in /core.
import type { MemoryTurnPlan } from '@alysium/rosemary';
// @ts-expect-error So are the budget's.
import type { MemoryBudgetRequest } from '@alysium/rosemary';
// @ts-expect-error And history selection's.
import type { MemoryHistoryRequest } from '@alysium/rosemary';
// @ts-expect-error The records' types are in /records.
import type { ContinuityWriterInput } from '@alysium/rosemary';
// @ts-expect-error So are the sizer's.
import type { ContinuitySizing } from '@alysium/rosemary';
// @ts-expect-error The recall result is in /recall.
import type { ConversationRecallResult } from '@alysium/rosemary';
// @ts-expect-error A lookup's result is in /models.
import type { ModelFactsResult as RootFactsResult } from '@alysium/rosemary';
// @ts-expect-error Measurement options are in /posthog.
import type { PostHogOptions } from '@alysium/rosemary';
// @ts-expect-error The in-memory host is in /testing.
import type { InMemoryHost as RootHost } from '@alysium/rosemary';

type Exactly<Actual, Expected> = [Actual] extends [Expected]
  ? [Expected] extends [Actual] ? true : false
  : false;

// The root declares exactly the front door, each function as its subpath declares it.
true satisfies Exactly<keyof typeof topLevel, 'createChatMemory' | 'createModelFacts' | 'testRecordStore'>;
true satisfies Exactly<typeof topLevel.createChatMemory, typeof core.createChatMemory>;
true satisfies Exactly<typeof topLevel.createModelFacts, typeof models.createModelFacts>;
true satisfies Exactly<typeof topLevel.testRecordStore, typeof testing.testRecordStore>;
// Each root type is the one its subpath declares.
true satisfies Exactly<RootSearchPorts, ConversationSearchPorts>;
true satisfies Exactly<RootSpeaker, ContinuitySpeaker>;
true satisfies Exactly<RootStoreUnderTest, RecordStoreUnderTest>;
true satisfies Exactly<CompactionWindowReport, core.CompactionWindowReport>;
true satisfies Exactly<ModelFactsResolver, models.ModelFactsResolver>;

// Each subpath declares exactly the names it exports at runtime.
true satisfies Exactly<keyof typeof anthropic, 'answerWithSearch'>;
true satisfies Exactly<keyof typeof core,
  | 'MEMORY_HOST_CONTRACT_VERSION' | 'MEMORY_HOST_PORT_STATUS' | 'createCountedTokenEstimator' | 'createChatMemory' | 'defaultTokenEstimator'
  | 'planMemoryAssembly' | 'planMemoryBudget'
  | 'planMemoryPromptCache' | 'planMemoryTurn' | 'prepareMemoryCheckpoint' | 'selectMemoryHistory'
  | 'reserveConversationSpend' | 'settleConversationSpend' | 'dispatchMemoryRequest'>;
true satisfies Exactly<keyof typeof posthog, 'withPostHog'>;
true satisfies Exactly<keyof typeof records,
  | 'CONTINUITY_RECORD_SCHEMA_VERSION' | 'createContinuitySizer' | 'planContinuityFolds'
  | 'planSizedContinuityFolds' | 'prepareContinuitySnapshot' | 'validateContinuityRecord'
  | 'writeContinuityRecord'>;
true satisfies Exactly<keyof typeof recall,
  | 'CONVERSATION_SEARCH_CONTRACT_VERSION' | 'readConversationSearchSource'
  | 'recallConversationPassages' | 'searchConversation'
  | 'MIN_RESULT_BYTES' | 'RECALL_GUIDANCE' | 'SEARCH_CONTROL_BYTES' | 'SEARCH_TOOL_DEFINITION'
  | 'createSearchTool' | 'searchBeforeAnswer'>;
true satisfies Exactly<keyof typeof models, 'createModelFacts'>;
true satisfies Exactly<keyof typeof testing, 'createInMemoryHost' | 'testRecordStore'>;

// Wrapping a memory preserves the host's message type.
export function measureTurn<Message extends MemoryMessage>(memory: Memory, request: PrepareTurnRequest<Message>) {
  const options: posthog.PostHogOptions = {
    capture(event, properties) {
      event satisfies 'rosemary_operation';
      properties satisfies posthog.RosemaryProperties;
    },
  };
  return posthog.withPostHog(memory, options).prepareTurn(request) satisfies Promise<PreparedTurn<Message>>;
}

// Each constant keeps its literal type in its subpath.
core.MEMORY_HOST_CONTRACT_VERSION satisfies '1.0.0';
core.MEMORY_HOST_PORT_STATUS satisfies MemoryHostPortStatus;
records.CONTINUITY_RECORD_SCHEMA_VERSION satisfies 'continuity-record-v1';
recall.CONVERSATION_SEARCH_CONTRACT_VERSION satisfies '1.0.0';

// A consumer can work through the subpaths alone, with each subpath's own types.
const written: WriterResult = { status: 'written', record: 'Summary.', usage: { inputTokens: 1, outputTokens: 1 } };
const writer: WriterPort = { write: async () => written };
const host: InMemoryHost = testing.createInMemoryHost('subpath-consumer', writer);
const estimator: TokenEstimatorPort = { version: 'subpath-consumer-v1', estimateInputTokens: () => 1 };
const turnPorts: MemoryTurnPorts = { estimator, checkpoints: host.checkpoints };
const turn: MemoryTurn = {
  conversationId: 'subpath-consumer', modelId: 'fixture/answer', mode: 'compaction',
  checkpointId: 'subpath-checkpoint', requiredInput: 'Current question', maxInputTokens: 100, history: [],
};
const preparation: CheckpointPreparation = {
  conversationId: 'subpath-consumer', modelId: 'fixture/writer', expectedCoveredThrough: 0, history: [],
};
const visitor: ContinuitySpeaker = 'visitor';
const catalog: ModelFactsSource = async () => ({
  'fixture/answer': { contextWindowTokens: 8_192, priceStep: { state: 'none_published' } },
});

export async function useEverySubpath(
  foldInput: ContinuityFoldInput,
  searchPorts: ConversationSearchPorts,
  question: ConversationRecallRequest,
) {
  const prepared = await core.prepareMemoryCheckpoint(preparation, host);
  const plan = await core.planMemoryTurn(turn, turnPorts);
  if (plan.status === 'ready' && plan.mode === 'compaction') console.log(plan.checkpoint.record, prepared.status);

  const result = records.prepareContinuitySnapshot(foldInput);
  if (result.status === 'prepared') {
    const snapshot: ContinuitySnapshot = result.snapshot;
    const folds = records.planContinuityFolds(snapshot, (units) => units.length <= 4);
    if (folds.status === 'planned') console.log(folds.folds.length);
  }

  const facts: ModelFactsResult = await models.createModelFacts({ gateway: false, source: catalog }).resolve('fixture/answer');
  if (facts.status === 'ready') console.log(facts.tightest.ceiling, facts.models[0].sources.contextWindowTokens);

  const recalled = await recall.recallConversationPassages(question, searchPorts);
  if (recalled.status === 'verified') {
    console.log(recalled.passages.filter((passage) => passage.citation.speaker === visitor).length);
  }

  const freshChat = (): RecordStoreUnderTest =>
    ({ conversationId: 'subpath-consumer', ...testing.createInMemoryHost('subpath-consumer', writer) });
  await testing.testRecordStore(freshChat);
}

// The root's three functions are the front door: the setup, its model facts, and the store check.
export function useTheRoot(store: MemoryRecordStore, generate: MemoryGenerate, searchIndex: RootSearchPorts) {
  const memory: Memory = topLevel.createChatMemory({ model: 'anthropic/claude-haiku-5.5', models: topLevel.createModelFacts(), store, generate, searchIndex });
  const chat: MemoryStoreUnderTest = { conversationId: 'root-consumer', store, revoke() {} };
  return { memory, kit: topLevel.testRecordStore(() => chat) };
}

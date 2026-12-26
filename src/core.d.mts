import type { MemoryBudgetEstimator, MemoryBudgetPlan, MemoryBudgetRequest } from './ports/budget.d.mts';
import type { MemoryAssemblyPlan, MemoryAssemblyPorts, MemoryAssemblyRequest } from './ports/checkpoint-assembly.d.mts';
import type {
  CheckpointPreparation,
  CheckpointPreparationPorts,
  CheckpointPreparationResult,
  EstimatedRequest,
  HistoryGroup,
  MemoryHistoryGroup,
  MemoryHostPortStatus,
  MemoryTurn,
  MemoryTurnPlan,
  MemoryTurnPorts,
} from './ports/contracts.d.mts';
import type { MemoryHistoryPorts, MemoryHistoryRequest, MemoryHistorySelection } from './ports/history-selection.d.mts';
import type { Memory, MemoryOptions } from './ports/memory.d.mts';
import type { ConversationLedger, SpendAttempt, SpendRefusal, SpendReservation, SpendSettlement, SpendUsage } from './ports/conversation-spend.d.mts';
import type { MemoryPromptCachePlan, MemoryPromptCacheRequest } from './ports/prompt-cache.d.mts';

export type * from './ports/budget.d.mts';
export type * from './ports/checkpoint-assembly.d.mts';
export type * from './ports/contracts.d.mts';
export type * from './ports/conversation-spend.d.mts';
export * from './ports/transport.mjs';
export type * from './ports/history-selection.d.mts';
export type * from './ports/memory.d.mts';
export type * from './ports/prompt-cache.d.mts';

/** The front door: one setup call, then `prepareTurn` each turn. Throws when a setting is unusable. */
export declare function createChatMemory(options: MemoryOptions): Memory;

/** Opt in at each billable operation, including retries. The host supplies a trusted quote and durable ledger. */
export declare function reserveConversationSpend(
  ledger: ConversationLedger, attempt: SpendAttempt
): Promise<SpendReservation | SpendRefusal>;

/** Report a final charge or retain the hold. Can be replayed with the original quote after restart. */
export declare function settleConversationSpend(
  ledger: ConversationLedger, attempt: SpendAttempt, usage: SpendUsage
): Promise<SpendSettlement>;

/**
 * The SDK's own token estimate, for any model: each text counts its UTF-8 bytes over 2, rounded up, plus 4. It errs high;
 * see the README's "Token estimate".
 */
export declare const defaultTokenEstimator: {
  readonly version: 'utf8-bytes-div2-v1';
  estimateInputTokens<Group extends MemoryHistoryGroup>(request: EstimatedRequest<Group>): number;
};

/**
 * The estimate scaled to a count of the whole conversation, such as a `countTokens` count: the whole conversation
 * measures exactly `count`, and each part the same share of it as of the estimate. For a count that fits under the hard
 * limit, or one above the estimate (and plan with `defaultTokenEstimator` if that plan is refused); for any other count,
 * plan with `defaultTokenEstimator`. See the README's "Exact token counts".
 */
export declare function createCountedTokenEstimator<Group extends MemoryHistoryGroup>(
  count: number,
  conversation: EstimatedRequest<Group>
): {
  readonly version: 'counted-utf8-bytes-div2-v1';
  estimateInputTokens(request: EstimatedRequest<Group>): number;
};

export declare function planMemoryBudget<Input>(
  request: MemoryBudgetRequest<Input>,
  estimator: MemoryBudgetEstimator<Input>
): MemoryBudgetPlan;

export declare const MEMORY_HOST_CONTRACT_VERSION: '1.0.0';
export declare const MEMORY_HOST_PORT_STATUS: MemoryHostPortStatus;

export declare function planMemoryTurn<Group extends MemoryHistoryGroup = HistoryGroup>(
  turn: MemoryTurn<Group>,
  ports: MemoryTurnPorts<Group>
): Promise<MemoryTurnPlan<Group>>;

export declare function prepareMemoryCheckpoint<Group extends MemoryHistoryGroup = HistoryGroup>(
  preparation: CheckpointPreparation<Group>,
  ports: CheckpointPreparationPorts<Group>
): Promise<CheckpointPreparationResult>;

export declare function selectMemoryHistory<Required, Content, Message, Reference>(
  request: MemoryHistoryRequest<Required, Content>,
  ports: MemoryHistoryPorts<Required, Content, Message, Reference>
): Promise<MemoryHistorySelection<Content, Message, Reference>>;

export declare function planMemoryPromptCache(request: MemoryPromptCacheRequest): MemoryPromptCachePlan;

export declare function planMemoryAssembly<Required, Content, Message, Reference>(
  request: MemoryAssemblyRequest<Required, Content>,
  ports: MemoryAssemblyPorts<Required, Content, Message, Reference>
): Promise<MemoryAssemblyPlan>;

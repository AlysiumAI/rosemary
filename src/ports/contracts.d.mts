/** The fixture host supplies whole history groups in ascending sequence order. */
export interface HistoryGroup {
  readonly sequence: number;
  readonly user: string;
  readonly assistant: string;
}

/** An authorized historical message; host identities must not encode evaluator labels. */
export interface MemorySourceEvent {
  readonly id: string;
  readonly sequence: number;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly sessionId?: string;
  readonly date?: string;
}
/** A complete host-defined contiguous source group. Never padded or split by selection. */
export interface SourceHistoryGroup {
  readonly sequence: number;
  readonly events: readonly MemorySourceEvent[];
}
export type MemoryHistoryGroup = HistoryGroup | SourceHistoryGroup;

export interface MemoryTurn<Group extends MemoryHistoryGroup = HistoryGroup> {
  readonly conversationId: string;
  readonly modelId: string;
  readonly mode: 'recent' | 'compaction';
  readonly requiredInput: string;
  /** The host's effective input ceiling after its output and tool reserves, including any cost cap such as a price step. */
  readonly maxInputTokens: number;
  readonly history: readonly Group[];
  /** Safe nonnegative integer ceiling on historical messages; whole groups, excluding current. Paired groups count two; source groups count actual events.
   * Zero keeps no history. Omitted preserves behavior; invalid values refuse explicitly. */
  readonly recentMessageLimit?: number;
  readonly checkpointId?: string;
  /** This agent's soft compaction target: a positive token count, such as 400,000, at which compaction is due if the
   * percentage of the hard limit has not come first. It never limits what is sent. Invalid values refuse. */
  readonly compactionWindow?: number;
  /** Compaction is due at this integer percentage (1 to 100) of the hard limit, where no lower target applies. Omitted is 80;
   * invalid values refuse, in either mode. */
  readonly compactionPercentOfLimit?: number;
  /** The model's input limit after the same reserves, without a host cap. The hard limit is the smaller of this and
   * `maxInputTokens`: no plan sends more. Omitted leaves `maxInputTokens` as the hard limit; invalid values refuse. */
  readonly modelMaxInputTokens?: number;
  /** Without `recentMessageLimit`, the host keeps the newest whole groups within this many estimated tokens, each group
   * measured on its own, word for word beside each record, and the raise floor counts them. Omitted counts none, as
   * before. It never changes what is sent; invalid values refuse with `invalid_compaction_window`. */
  readonly verbatimTailTokens?: number;
}

/** Reported on every ready Compaction-mode plan, including fallbacks. It never changes what the plan sends. */
export interface CompactionWindowReport {
  /** The turn's `compactionWindow`, or null when it set none. */
  readonly target: number | null;
  readonly percentOfLimit: number;
  /** The smaller of `modelMaxInputTokens` and `maxInputTokens`. */
  readonly hardLimitTokens: number;
  /** `'model_limit'` when the model's own limit is the hard limit; `'host_budget'` when `maxInputTokens` is smaller, such as a
   * price-step cap, or when the turn gave no model limit. */
  readonly hardLimitSetBy: 'model_limit' | 'host_budget';
  /** The lowest of the target, the percentage of the hard limit and the hard limit itself, after any raise. */
  readonly thresholdTokens: number;
  /** `'hard_limit'` when the threshold is the hard limit, as at 100%: no room is left before the plan must cut history. */
  readonly setBy: 'target' | 'percent' | 'hard_limit';
  /** The threshold that would otherwise apply, when it was raised because the checkpoint's record and the recent messages kept
   * beside it already reach it, so compaction would be due every turn; null when none was. Before any checkpoint the record's
   * size is unknown. */
  readonly raisedFrom: 'target' | 'percent' | null;
  /** Estimated input for everything since the checkpoint the plan uses (from the start when it uses none), including every
   * newer message that `recentMessageLimit` leaves out. Null when the estimator cannot price it. */
  readonly estimatedConversationTokens: number | null;
  /** The estimate has reached `thresholdTokens`: prepare a checkpoint. Null when the estimate is unavailable. */
  readonly due: boolean | null;
}

export interface Checkpoint {
  readonly id: string;
  readonly coveredThrough: number;
  readonly record: string;
}

export interface EstimatedRequest<Group extends MemoryHistoryGroup = HistoryGroup> {
  readonly modelId: string;
  readonly requiredInput: string;
  readonly history: readonly Group[];
  readonly checkpoint?: Checkpoint;
}

export interface TokenEstimatorPort<Group extends MemoryHistoryGroup = HistoryGroup> {
  readonly version: string;
  /** Estimate the entire prepared input, including framing. Return whole tokens. */
  estimateInputTokens(request: EstimatedRequest<Group>): number;
}

export type CheckpointLoadResult =
  | { readonly status: 'ready'; readonly checkpoint: Checkpoint }
  | { readonly status: 'missing' | 'stale' | 'revoked' | 'unavailable' };

export interface CheckpointReadPort {
  /** Check current conversation authority before returning any record. */
  load(conversationId: string, checkpointId: string): Promise<CheckpointLoadResult>;
}

export interface MemoryTurnPorts<Group extends MemoryHistoryGroup = HistoryGroup> {
  readonly estimator: TokenEstimatorPort<Group>;
  readonly checkpoints: CheckpointReadPort;
}

export interface FixtureSelection {
  readonly state: 'intact' | 'policy_limited' | 'budget_limited';
  readonly included: number;
  readonly omitted: number;
}

export type FallbackReason =
  | 'checkpoint_missing'
  | 'checkpoint_stale'
  | 'checkpoint_revoked'
  | 'checkpoint_unavailable'
  | 'checkpoint_over_budget';

export type ReadyMemoryTurn<Group extends MemoryHistoryGroup = HistoryGroup> = {
  readonly status: 'ready';
  readonly estimatorVersion: string;
  readonly estimatedInputTokens: number;
  readonly requiredInput: string;
  readonly history: readonly Group[];
  readonly selection: FixtureSelection;
  readonly compactionWindow?: CompactionWindowReport;
} & (
  | { readonly mode: 'recent' }
  | { readonly mode: 'compaction'; readonly checkpoint: Checkpoint }
  | { readonly mode: 'fallback'; readonly fallbackReason: FallbackReason }
);

export type MemoryTurnPlan<Group extends MemoryHistoryGroup = HistoryGroup> =
  | ReadyMemoryTurn<Group>
  | {
      readonly status: 'refused';
      readonly reason: 'required_input_overflow' | 'budget_unavailable' | 'invalid_recent_message_limit' | 'invalid_source_history'
        | 'invalid_compaction_window';
      readonly estimatorVersion: string;
    };

export interface CheckpointPreparation<Group extends MemoryHistoryGroup = HistoryGroup> {
  readonly conversationId: string;
  readonly modelId: string;
  readonly expectedCoveredThrough: number;
  /** Already-bounded, authorized history after the base checkpoint, in ascending order. */
  readonly history: readonly Group[];
}

export interface CheckpointInstall {
  readonly conversationId: string;
  readonly leaseId: string;
  readonly expectedCoveredThrough: number;
  readonly coveredThrough: number;
  readonly record: string;
}

export type CheckpointInstallResult =
  | { readonly status: 'installed'; readonly checkpointId: string }
  | { readonly status: 'stale' | 'revoked' };

export interface CheckpointInstallPort {
  /** Recheck authority and compare the covered-through point atomically with installation. */
  install(candidate: CheckpointInstall): Promise<CheckpointInstallResult>;
}

export interface CheckpointSchedulerPort {
  reserve(conversationId: string): Promise<string | null>;
  release(leaseId: string): Promise<void>;
}

export interface WriterUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export type WriterResult =
  | {
      readonly status: 'written';
      readonly record: string;
      /** The last history group the record covers, when one run covers only part of the history. Defaults to the last group. */
      readonly coveredThrough?: number;
      readonly usage: WriterUsage;
    }
  | { readonly status: 'failed'; readonly usage: WriterUsage };

export interface WriterPort<Group extends MemoryHistoryGroup = HistoryGroup> {
  /** Report consumed usage for both success and a returned writer failure. */
  write(preparation: CheckpointPreparation<Group>, attemptId: string): Promise<WriterResult>;
}

export interface AdmissionAndChargePort {
  admit(conversationId: string, leaseId: string): Promise<string | null>;
  charge(attemptId: string, usage: WriterUsage): Promise<void>;
}

export interface CheckpointPreparationPorts<Group extends MemoryHistoryGroup = HistoryGroup> {
  readonly checkpoints: CheckpointInstallPort;
  readonly scheduler: CheckpointSchedulerPort;
  readonly writer: WriterPort<Group>;
  readonly admissionAndCharge: AdmissionAndChargePort;
}

export type CheckpointPreparationResult =
  | CheckpointInstallResult
  | { readonly status: 'nothing_to_fold' | 'busy' | 'admission_denied' | 'writer_failed' };

export interface InMemoryHost extends CheckpointPreparationPorts {
  readonly checkpoints: CheckpointReadPort & CheckpointInstallPort;
  revoke(): void;
  charges(): readonly WriterUsage[];
}

export type MemoryHostPortStatus = Readonly<Record<
  'tokenEstimator' | 'selector' | 'checkpointStore' | 'scheduler' | 'writer' | 'admissionAndCharge' | 'conversationSearch',
  /**
   * `app-supplied`: the app passes its own to `createChatMemory`. `sdk-default`: the front door supplies a working default,
   * which an app may replace where `createChatMemory` takes one, such as `lock`.
   */
  { readonly status: 'fixture-only' | 'app-supplied' | 'sdk-default' }
>>;

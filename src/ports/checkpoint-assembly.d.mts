import type {
  MemoryHistoryAnchor,
  MemoryHistoryLimits,
  MemoryHistoryPorts,
  MemoryHistoryRequest,
  MemoryHistorySelection,
} from './history-selection.d.mts';

/** Exact scope as projected by the host's authorized checkpoint reader. */
export interface MemoryAssemblyBinding {
  readonly configurationDigest: string;
  readonly routeRevision: string;
  readonly authorizationEpoch: number;
  readonly entitlementEpoch: number;
  readonly lineageEpoch: number;
  readonly rolloutGeneration: number;
}

interface AssemblyTurnIdentity {
  readonly historyAnchor: MemoryHistoryAnchor;
  readonly currentMessageId: string;
}

interface AssemblyCheckpointReference {
  readonly checkpointId: string;
  readonly revision: string;
  readonly coveredThrough: number;
}

export interface MemoryAssemblyCheckpointMetadata extends AssemblyCheckpointReference {
  readonly conversationId: string;
  readonly binding: MemoryAssemblyBinding;
  /** Host identity for the writer model, prompt revision and record schema. */
  readonly writerContractId: string;
  readonly estimatedTokens: number;
  readonly estimatorVersion: string;
  readonly modelFamily: string;
}

export interface MemoryAssemblyRequest<Required, Content> {
  readonly history: MemoryHistoryRequest<Required, Content>;
  readonly lifecycle: 'admitted' | 'retry' | 'reconnect' | 'stopped';
  readonly context:
    | { readonly mode: 'request_local' }
    | {
        readonly mode: 'stored';
        readonly checkpoint:
          | { readonly mode: 'disabled' }
          | {
              readonly mode: 'enabled';
              readonly checkpointId?: string;
              readonly estimationModelFamily: string;
              readonly framingAndOvershootReserve: number;
              readonly mismatchReserve?: number;
            };
      };
}

type HistoryPorts<Required, Content, Message, Reference> = MemoryHistoryPorts<
  Required,
  Content,
  Message,
  Reference
>;

export interface MemoryAssemblyPorts<Required, Content, Message, Reference> extends HistoryPorts<
  Required,
  Content,
  Message,
  Reference
> {
  /** Reads replay supplied with this request, using the same ordering and anchor contract. */
  readRequestLocalPage: HistoryPorts<Required, Content, Message, Reference>['readPage'];
  /** Returns content-free metadata for this exact checkpoint after checking conversation access. */
  readCheckpoint(
    input: AssemblyTurnIdentity & { readonly checkpointId: string }
  ): Promise<
    | { readonly status: 'ready'; readonly metadata: MemoryAssemblyCheckpointMetadata }
    | { readonly status: 'missing' | 'stale' | 'revoked' | 'unavailable' }
  >;
  readAuthority(
    input: AssemblyTurnIdentity & AssemblyCheckpointReference
  ): Promise<
    | { readonly status: 'ready'; readonly binding: MemoryAssemblyBinding }
    | { readonly status: 'revoked' | 'unavailable' }
  >;
  /** Projects finalized coverage and gaps from recorded lineage in the protected history reach. */
  readLineage(
    input: AssemblyTurnIdentity &
      AssemblyCheckpointReference & { readonly limits: MemoryHistoryLimits }
  ): Promise<
    | { readonly status: 'verified'; readonly gapBeforeReach: boolean }
    | { readonly status: 'unverified' | 'superseded' }
  >;
  qualifiedAnswerModels(
    input: AssemblyTurnIdentity &
      AssemblyCheckpointReference & {
        readonly writerContractId: string;
        readonly answerModelIds: readonly string[];
      }
  ): Promise<readonly string[]>;
}

export type MemoryAssemblyFallbackReason =
  | 'checkpoint_disabled'
  | 'checkpoint_missing'
  | 'checkpoint_stale'
  | 'checkpoint_revoked'
  | 'checkpoint_unavailable'
  | 'checkpoint_lineage_unverified'
  | 'checkpoint_lineage_superseded'
  | 'checkpoint_unqualified'
  | 'checkpoint_estimate_unavailable'
  | 'checkpoint_over_budget';

interface AssemblySelected {
  readonly status: 'selected';
  readonly currentMessageId: string;
  readonly rowIds: readonly string[];
  readonly attachments: readonly {
    readonly id: string;
    readonly messageId: string;
    readonly messageIndex: number;
    readonly sizeBytes: number;
  }[];
  readonly historyState: 'intact' | 'policy_limited' | 'budget_limited' | 'scan_limited';
  /** Null when completeness is unproven. In a checkpoint tail, excludes checkpoint-covered rows. */
  readonly omitted: number | null;
  readonly estimatorVersion: string;
  readonly estimatedInputTokens: number;
  readonly maxInputTokens: number;
}

export type MemoryAssemblyPlan =
  | (AssemblySelected &
      (
        | { readonly mode: 'request_local' }
        | {
            readonly mode: 'whole_history';
            /** Why this turn's named checkpoint could not be used, while the whole history still fit. */
            readonly recordUnused?: MemoryAssemblyFallbackReason;
          }
        | { readonly mode: 'bounded_fallback'; readonly reason: MemoryAssemblyFallbackReason }
        | {
            readonly mode: 'checkpoint_tail';
            readonly checkpoint: AssemblyCheckpointReference;
            readonly answerModelIds: readonly string[];
            readonly checkpointTokens: number;
            readonly estimatorMismatch: boolean;
            readonly tailCoverage: 'complete' | 'gap' | 'unknown';
          }
      ))
  | Exclude<MemoryHistorySelection<never, never, never>, { status: 'selected' }>
  | { readonly status: 'skipped'; readonly reason: 'reconnect' | 'stopped' };

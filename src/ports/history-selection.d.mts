import type { MemoryBudgetEstimator, MemoryBudgetPlan, MemoryBudgetRequest } from './budget.d.mts';

export interface MemoryHistoryAnchor {
  readonly conversationId: string;
  readonly throughSequence: number;
  /** Present for a persisted current turn. Without it, throughSequence is the pre-save high-water mark. */
  readonly admittedMessageId?: string;
}

interface HistoryRowKey {
  readonly id: string;
  readonly sequence: number;
  /** Host-measured row contribution when a compatibility byte limit is enabled. */
  readonly serializedBytes?: number;
}

/** Content is in the host's replay shape, with stored tool activity removed. */
export interface MemoryHistoryMessage<Content> extends HistoryRowKey {
  readonly role: 'user' | 'assistant' | 'system';
  readonly content: Content;
}

export type MemoryHistoryRow<Content> =
  | MemoryHistoryMessage<Content>
  | (HistoryRowKey & { readonly role: 'tool_activity' });

export interface MemoryHistoryPageRequest {
  readonly anchor: MemoryHistoryAnchor;
  readonly beforeSequence: number | null;
  readonly limit: number;
}

export type MemoryHistoryPage<Content> =
  | {
      readonly status: 'ready';
      /** Strictly newest first, with the admitted user first on the initial page. */
      readonly rows: readonly MemoryHistoryRow<Content>[];
      /** The page's oldest sequence, or null only when authorized exhaustion is proven. */
      readonly nextBeforeSequence: number | null;
    }
  | { readonly status: 'unavailable' };

export interface MemoryHistoryEstimateInput<Required, Content> {
  readonly required: Required;
  /** Chronological replay, ending with the current user exactly once. */
  readonly messages: readonly MemoryHistoryMessage<Content>[];
}

export interface MemoryHistoryLimits {
  readonly pageSize: number;
  /** Raw rows, including a persisted current row when present. */
  readonly routeReachRows?: number;
  readonly compatibilityRows?: number;
  readonly compatibilityBytes?: number;
  /** The local v1 default is 5,000 raw rows. */
  readonly scanRows?: number;
  readonly blockSize: number;
  readonly attachmentBytes: number;
}

export interface MemoryHistoryRequest<Required, Content> {
  readonly anchor: MemoryHistoryAnchor;
  readonly current: MemoryHistoryMessage<Content> & { readonly role: 'user' };
  /** Supported current attachments that the host has admitted and must materialize. */
  readonly requiredCurrentAttachmentIds?: readonly string[];
  readonly required: Required;
  readonly budget: Omit<MemoryBudgetRequest<never>, 'requiredInput'>;
  readonly limits: MemoryHistoryLimits;
  /** Safe nonnegative integer ceiling; whole sequence blocks, excluding current/system/tool activity.
   * Zero keeps current only. Omitted preserves behavior; invalid values refuse explicitly. */
  readonly recentMessageLimit?: number;
}

export interface MemoryHistoryAttachment<Reference> {
  readonly id: string;
  readonly messageId: string;
  readonly messageIndex: number;
  readonly sizeBytes: number;
  readonly reference: Reference;
}

export type MemoryHistoryMaterialization<Message, Reference> =
  | {
      readonly status: 'ready';
      readonly messages: readonly Message[];
      readonly attachments: readonly MemoryHistoryAttachment<Reference>[];
    }
  | { readonly status: 'unavailable' | 'required_input_overflow' };

export interface MemoryHistoryPorts<Required, Content, Message, Reference> {
  /** Each page must check authorization and preserve the supplied anchor. */
  readPage(request: MemoryHistoryPageRequest): Promise<MemoryHistoryPage<Content>>;
  /**
   * Count the entire candidate including framing and attachment bounds. With the
   * same basis, including an earlier message cannot lower the conservative estimate.
   */
  readonly estimator: MemoryBudgetEstimator<MemoryHistoryEstimateInput<Required, Content>>;
  /** Interpret the selected rows, including host placeholders and attachment policy. */
  materialize(input: {
    readonly messages: readonly MemoryHistoryMessage<Content>[];
    readonly maxAttachmentBytes: number;
  }): Promise<MemoryHistoryMaterialization<Message, Reference>>;
}

export type MemoryHistoryState =
  | 'intact'
  | 'policy_limited'
  | 'budget_limited'
  | 'scan_limited'
  | 'unavailable';

export type MemoryHistorySelection<Content, Message, Reference> =
  | {
      readonly status: 'selected';
      readonly state: Exclude<MemoryHistoryState, 'unavailable'>;
      readonly certainty: 'estimated';
      readonly included: number;
      readonly omitted: number | null;
      readonly estimatedInputTokens: number;
      readonly estimatorVersion: string;
      readonly budget: Extract<MemoryBudgetPlan, { status: 'ready' }>;
      readonly rows: readonly MemoryHistoryMessage<Content>[];
      readonly messages: readonly Message[];
      readonly attachments: readonly MemoryHistoryAttachment<Reference>[];
    }
  | {
      readonly status: 'unavailable';
      readonly state: 'unavailable';
      readonly certainty: 'unavailable';
      readonly included: 0;
      readonly omitted: null;
      readonly estimatorVersion: string;
    }
  | {
      readonly status: 'refused';
      readonly reason: 'required_input_overflow' | 'budget_unavailable' | 'invalid_recent_message_limit';
      readonly certainty: 'estimated' | 'unavailable';
      readonly estimatorVersion: string;
    };

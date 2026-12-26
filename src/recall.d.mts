import type {
  ConversationRecallRequest,
  ConversationRecallResult,
  ConversationSearchCandidate,
  ConversationSearchPorts,
  ConversationSearchReadRequest,
  ConversationSearchRequest,
  ConversationSearchSource,
} from './ports/conversation-search.d.mts';
import type { VerifiedContinuityRecord } from './ports/continuity-record.d.mts';
import type { MemoryEvent, MemorySearchTool } from './ports/memory.d.mts';

export type * from './ports/conversation-search.d.mts';
export type { MemoryEvent, MemorySearchResult, MemorySearchTool } from './ports/memory.d.mts';
export type { ContinuitySpeaker } from './ports/continuity-record.d.mts';

export declare const CONVERSATION_SEARCH_CONTRACT_VERSION: '1.0.0';
export declare function searchConversation(
  request: ConversationSearchRequest,
  ports: Pick<ConversationSearchPorts, 'searchCandidates'>
): Promise<readonly ConversationSearchCandidate[]>;
export declare function readConversationSearchSource(
  request: ConversationSearchReadRequest,
  ports: Pick<ConversationSearchPorts, 'readSource'>
): Promise<ConversationSearchSource | null>;
export declare function recallConversationPassages(
  request: ConversationRecallRequest,
  ports: ConversationSearchPorts
): Promise<ConversationRecallResult>;

/** The `search_conversation` tool as the model receives it: its name, description and input schema, as JSON. */
export declare const SEARCH_TOOL_DEFINITION: string;
/** UTF-8 bytes each turn keeps for search control replies, on top of its result room. */
export declare const SEARCH_CONTROL_BYTES: number;
/** The least result room, in UTF-8 bytes, that a search can use. */
export declare const MIN_RESULT_BYTES: number;
/** The recall sentence the record note and the tool description share. */
export declare const RECALL_GUIDANCE: string;

/**
 * The search before the answer: the index's best matches that the turn doesn't already show, within `roomBytes`.
 * Resolves to null when the message asks nothing searchable or nothing verified fits. A failure goes to `onEvent`.
 */
export declare function searchBeforeAnswer(request: {
  readonly conversationId: string;
  readonly searchIndex: ConversationSearchPorts;
  readonly message: { readonly content?: unknown };
  /** The messages the turn sends, whose text a passage needn't repeat. */
  readonly shown: readonly unknown[];
  /** The record the turn sends, whose cited quotes a passage needn't repeat. */
  readonly record?: VerifiedContinuityRecord;
  readonly roomBytes: number;
  readonly onEvent?: (event: MemoryEvent) => unknown;
}): Promise<{ readonly message: { readonly role: 'user'; readonly content: string }; readonly bytes: number } | null>;

/**
 * The `search_conversation` tool for one turn. It shares `resultBytes` with the search before the answer, whose
 * `bytes` go in `beforeAnswerBytes`, and runs one search at a time.
 */
export declare function createSearchTool(settings: {
  readonly conversationId: string;
  readonly searchIndex: ConversationSearchPorts;
  readonly resultBytes: number;
  readonly beforeAnswerBytes: number;
  readonly onEvent?: (event: MemoryEvent) => unknown;
}): MemorySearchTool;

import type { ContinuitySpeaker } from './continuity-record.d.mts';

export interface ConversationSearchScope {
  readonly conversationId: string;
  readonly sessionId?: string;
  /** Inclusive UTC timestamp. The caller resolves dates in its own timezone. */
  readonly sentAtFrom?: string;
  /** Exclusive UTC timestamp. */
  readonly sentAtBefore?: string;
}

export interface ConversationSearchRequest extends ConversationSearchScope {
  readonly query: string;
  /** Positive safe integer. Caps the number of ranked candidates read from the host. */
  readonly limit: number;
}

export interface ConversationSearchPassageRef {
  readonly conversationId: string;
  readonly messageId: string;
  /** Half-open UTF-8 byte range in the message's authorized, displayable text. */
  readonly startByte: number;
  readonly endByte: number;
  /** Opaque host revision or fingerprint that changes when the displayable source changes. */
  readonly revision: string;
}

export interface ConversationSearchCandidate extends ConversationSearchPassageRef {
  readonly speaker: ContinuitySpeaker;
  /** Stable nonnegative integer position within the conversation. */
  readonly sequence: number;
  /** UTC timestamp supplied by the host when known. */
  readonly sentAt?: string;
  /** Opaque host session identifier within the conversation. Keep server-side. */
  readonly sessionId?: string;
  /** Explicit host lineage to a message in this conversation, when known. */
  readonly replyToMessageId?: string;
}

export interface ConversationSearchSourceRequest extends ConversationSearchPassageRef {
  /** Positive safe integer. The host may return at most this many UTF-8 bytes. */
  readonly maxBytes: number;
}

export interface ConversationSearchSource extends ConversationSearchCandidate {
  /** The freshly read passage only, verbatim. */
  readonly text: string;
}

export interface ConversationSearchReadRequest {
  readonly scope: ConversationSearchScope;
  readonly candidate: ConversationSearchCandidate;
  readonly maxBytes: number;
}

/**
 * The app's message index, which `createChatMemory` takes as `searchIndex`. Bind both operations to the current caller's
 * authority and history policy: the app authorizes the caller before it calls `prepareTurn`, and the index scopes
 * every call to the request's `conversationId`, so nothing is read once the chat is deleted or its access is revoked.
 */
export interface ConversationSearchPorts {
  /**
   * How the index matches automatic searches before the answer. A meaning index receives up to 2,048 UTF-8 bytes of
   * the user's text and applies its own relevance floor. Omit this field to use distinctive words and the shared-word
   * gate. The model's search tool always passes its query through to the index.
   */
  readonly matches?: 'words' | 'meaning';
  /** Search only eligible current-conversation history. Return references in ranked order. */
  searchCandidates(
    request: ConversationSearchRequest
  ): Promise<readonly ConversationSearchCandidate[]>;
  /**
   * Recheck current authority. Return the exact authorized text for this range and revision,
   * or null when it cannot be read. Check byte boundaries against the displayable source.
   */
  readSource(request: ConversationSearchSourceRequest): Promise<ConversationSearchSource | null>;
}

export interface ConversationRecallRequest extends ConversationSearchRequest {
  /** Maximum UTF-8 bytes of the compact JSON representation of a verified result. */
  readonly maxResponseBytes: number;
}

export interface ConversationRecallCitation {
  /** Stable identity in the request's conversation. */
  readonly messageId: string;
  readonly speaker: ContinuitySpeaker;
  /** Stable position within the conversation. */
  readonly sequence: number;
  /** Half-open UTF-8 byte range in the authorized, displayable source. */
  readonly startByte: number;
  readonly endByte: number;
  /** UTC timestamp supplied by the fresh source when known. */
  readonly sentAt?: string;
}

export interface ConversationRecallPassage {
  readonly text: string;
  readonly citation: ConversationRecallCitation;
}

/** The passages that fit, in the order they were said: by message sequence, then start byte. */
export type ConversationRecallResult =
  | { readonly status: 'verified'; readonly passages: readonly ConversationRecallPassage[] }
  | { readonly status: 'unavailable' };

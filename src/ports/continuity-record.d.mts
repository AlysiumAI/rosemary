export type ContinuitySpeaker = 'visitor' | 'agent';

type ClosureReason = 'failed' | 'rejected' | 'cancelled' | 'expired' | 'empty_output';

export type ContinuityPart =
  | {
      readonly kind: 'text';
      readonly text: string;
      readonly provenance: 'authored' | 'delivered' | 'pasted' | 'unknown';
    }
  | {
      readonly kind: 'tool' | 'attachment' | 'reasoning' | 'knowledge' | 'skill';
      readonly value?: unknown;
    };

/** A fixture projection of a transcript row's lineage: where the message stands among questions and replies. The host supplies these states after resolving stored lineage. */
export type ContinuityLineage =
  | { readonly version: null; readonly state: 'legacy' }
  | ({ readonly version: 1 } & (
      | { readonly state: 'open' | 'unverified' | 'greeting' | 'source_event' }
      | { readonly state: 'answered'; readonly replyId: string }
      | { readonly state: 'closed'; readonly reason: ClosureReason }
      | {
          readonly state: 'superseded';
          readonly replacementId: string;
          readonly priorCloseReason?: ClosureReason;
        }
      | { readonly state: 'current_reply' | 'superseded_reply'; readonly questionId: string }
    ));

export interface ContinuityTranscriptRow {
  readonly conversationId: string;
  readonly id: string;
  readonly sequence: number;
  readonly role: 'user' | 'assistant' | 'system' | 'developer' | 'tool';
  readonly visible: boolean;
  readonly authorized: boolean;
  readonly lineage: ContinuityLineage;
  readonly parts: readonly ContinuityPart[];
}

export interface ContinuityFoldInput {
  readonly conversationId: string;
  readonly fromSequence: number;
  readonly throughSequence: number;
  readonly rows: readonly ContinuityTranscriptRow[];
}

export interface ContinuitySource {
  readonly id: string;
  readonly sequence: number;
  readonly speaker: ContinuitySpeaker;
  readonly text: string;
  readonly tainted: boolean;
}

export type ContinuityFoldUnit =
  | { readonly kind: 'source_event'; readonly source: ContinuitySource }
  | { readonly kind: 'greeting'; readonly opening: ContinuitySource }
  | {
      readonly kind: 'answered';
      readonly question: ContinuitySource;
      readonly answer: ContinuitySource;
    }
  | {
      readonly kind: 'unanswered';
      readonly question: ContinuitySource;
      readonly reason: ClosureReason;
    }
  | { readonly kind: 'question_only'; readonly question: ContinuitySource };

export interface ContinuitySnapshot {
  readonly fromSequence: number;
  readonly throughSequence: number;
  readonly units: readonly ContinuityFoldUnit[];
  readonly sources: readonly ContinuitySource[];
  readonly omitted: Readonly<{
    unauthorized: number;
    private: number;
    superseded: number;
    unverifiedLineage: number;
    nonTextParts: number;
    empty: number;
  }>;
}

export type ContinuitySnapshotResult =
  | { readonly status: 'prepared'; readonly snapshot: ContinuitySnapshot }
  | { readonly status: 'refused'; readonly reason: 'invalid_snapshot' };

export type ContinuityFoldPlan =
  | { readonly status: 'planned'; readonly folds: readonly (readonly ContinuityFoldUnit[])[] }
  | { readonly status: 'refused'; readonly reason: 'unit_over_budget' };

export interface ContinuityCitation {
  readonly sourceId: string;
  readonly speaker: ContinuitySpeaker;
  /**
   * UTF-8 byte offsets in the redacted source; end is exclusive. When they don't hold the quote exactly, the validator
   * uses the quote's byte-exact occurrence in the source nearest startByte, and the verified citation carries its offsets.
   * A citation of a message the snapshot leaves out takes the range of the saved record's citation of the same message,
   * speaker and quote.
   */
  readonly startByte: number;
  readonly endByte: number;
  readonly quote: string;
}

export interface VerifiedContinuityCitation extends ContinuityCitation {
  readonly sequence: number;
  readonly tainted: boolean;
}

export interface VerifiedContinuityClaim {
  readonly text: string;
  readonly citations: readonly VerifiedContinuityCitation[];
  readonly tainted: boolean;
}

export type ContinuityClaimCategory =
  | 'goal'
  | 'accepted_decision'
  | 'suggestion'
  | 'completed_action'
  | 'open_item'
  | 'exact_identifier'
  | 'third_party_fact';

export type VerifiedContinuityEntry =
  | { readonly category: ContinuityClaimCategory; readonly claim: VerifiedContinuityClaim }
  | { readonly category: 'standing_instruction'; readonly citation: VerifiedContinuityCitation }
  | {
      readonly category: 'correction' | 'withdrawal';
      readonly prior: VerifiedContinuityClaim;
      readonly latest: VerifiedContinuityClaim;
    };

export interface VerifiedContinuityRecord {
  readonly schemaVersion: 'continuity-record-v1';
  readonly frame: 'user_data';
  readonly tainted: boolean;
  readonly entries: readonly VerifiedContinuityEntry[];
}

export type ContinuityRecordRejection =
  | 'invalid_record'
  | 'invalid_citation'
  | 'unverified_text'
  | 'tainted_instruction'
  | 'invalid_chronology';

/** A candidate entry the validator left out of the record: its index in the candidate's entries, and why. */
export interface ContinuityDroppedEntry {
  readonly index: number;
  readonly reason: ContinuityRecordRejection;
}

/**
 * `validated` keeps the candidate's valid entries; `dropped` lists the others, and is absent when there are none.
 * `rejected`: the frame is invalid, or every entry is, with the first one's reason.
 */
export type ContinuityRecordResult =
  | {
      readonly status: 'validated';
      readonly record: VerifiedContinuityRecord;
      readonly dropped?: readonly ContinuityDroppedEntry[];
    }
  | { readonly status: 'rejected'; readonly reason: ContinuityRecordRejection };

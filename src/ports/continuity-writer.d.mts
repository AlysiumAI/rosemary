import type {
  ContinuityFoldUnit,
  ContinuityRecordRejection,
  ContinuitySnapshot,
  VerifiedContinuityRecord,
} from './continuity-record.d.mts';
import type {
  ContinuitySizer,
  ContinuitySizing,
  ContinuityTokenPart,
  RenderContinuityFold,
} from './continuity-sizing.d.mts';

export interface ContinuityWriterModel {
  readonly sizer: ContinuitySizer;
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
}

/** The last written record and the coveredThrough its run returned. */
export interface ContinuityPreviousRecord {
  readonly record: VerifiedContinuityRecord;
  readonly coveredThrough: number;
}

export interface ContinuityWriterRequest {
  /**
   * The whole chat, from its first message. With previous, only units with a message after
   * previous.coveredThrough are folded; a regenerated reply brings its earlier question.
   */
  readonly snapshot: ContinuitySnapshot;
  /** Omit for a chat's first record. */
  readonly previous?: ContinuityPreviousRecord;
  readonly configuredModelId: string;
  /** Host-resolved eligibility for this answer model or an explicit evaluation pair. */
  readonly models: readonly ContinuityWriterModel[];
  /** The most folds one run writes, also capped by maxAttempts. The next run continues the rest. */
  readonly maxFolds: number;
  readonly maxAttempts: number;
  readonly writeOutputTokens: number;
  readonly condenseOutputTokens: number;
  /** Default true: a reply cut off at its length gets one retry with twice the room. `false` fails it as `length_limit`. */
  readonly lengthRetry?: boolean;
  readonly timeoutMs: number;
}

export interface ContinuityWriterInput {
  readonly kind: 'write' | 'condense';
  readonly units: readonly ContinuityFoldUnit[];
  readonly prior?: VerifiedContinuityRecord;
  readonly targetTokens: number;
  /** The same target in characters, which a model can relate to the text it writes. */
  readonly maxCharacters: number;
}

export interface ContinuityWriterSelectionRequest {
  readonly configuredModelId: string;
  readonly allowlistedModelIds: readonly string[];
  readonly estimatedInputTokens: number;
  readonly maxOutputTokens: number;
}

type RoutingOptions = Readonly<Record<string, unknown>> & {
  readonly models?: readonly string[];
};
export type ContinuityWriterSelection =
  | {
      readonly outcome: 'selected';
      readonly primaryModelId: string;
      readonly providerOptions: { readonly gateway?: RoutingOptions };
    }
  | { readonly outcome: 'unavailable' };

export interface ContinuityWriterAttempt {
  readonly kind: 'writer' | 'length_retry' | 'transient_retry' | 'condense';
  readonly ordinal: number;
  readonly configuredModelId: string;
  readonly allowedModelIds: readonly string[];
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly timeoutMs: number;
}

export interface ContinuityWriterDispatch {
  readonly modelId: string;
  readonly parts: readonly ContinuityTokenPart[];
  readonly maxOutputTokens: number;
  readonly maxRetries: 0;
  readonly providerOptions: {
    readonly gateway: RoutingOptions & { readonly tags: readonly [string] };
  };
}

export interface ContinuityWriterModelIdentity {
  readonly modelId: string;
  readonly providerId: string;
}

interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly providerCostUsd?: number;
}

export type ContinuityProviderUsage =
  | { readonly status: 'known'; readonly usage: Usage }
  | { readonly status: 'partial'; readonly usage: Partial<Usage> }
  | { readonly status: 'unknown' };

export type ContinuityProviderReport = ContinuityProviderUsage & {
  readonly servedModel?: ContinuityWriterModelIdentity;
  readonly generationId?: string;
};

interface ProviderReply {
  readonly routingMetadata?: unknown;
  readonly usage: ContinuityProviderUsage;
  readonly generationId?: string;
}

export type ContinuityProviderReply = ProviderReply &
  (
    | { readonly status: 'complete'; readonly candidate: unknown }
    | { readonly status: 'length' | 'partial' | 'failed' }
    | {
        /** The provider conclusively rejected the call before doing billable work. */
        readonly status: 'retryable';
        readonly usage: {
          readonly status: 'known';
          readonly usage: {
            readonly inputTokens: 0;
            readonly outputTokens: 0;
            readonly providerCostUsd: 0;
          };
        };
      }
  );

export interface ContinuityWriterPorts {
  /** Renders the full bounded request with room for the prior record. */
  readonly renderPlanningInput: RenderContinuityFold;
  renderInput(input: ContinuityWriterInput): readonly ContinuityTokenPart[];
  select(request: ContinuityWriterSelectionRequest): ContinuityWriterSelection;
  reserve(
    attempt: ContinuityWriterAttempt
  ): Promise<
    { readonly status: 'admitted'; readonly attemptKey: string } | { readonly status: 'refused' }
  >;
  claimDispatch(
    attemptKey: string
  ): Promise<
    { readonly status: 'dispatch'; readonly gatewayTag: string } | { readonly status: 'refused' }
  >;
  report(attemptKey: string, result: ContinuityProviderReport): Promise<void>;
  confirmServedModel(routingMetadata: unknown): ContinuityWriterModelIdentity | undefined;
  generate(input: ContinuityWriterDispatch, signal: AbortSignal): Promise<ContinuityProviderReply>;
  /** Return on deadline and abort the supplied signal even when a provider connection lingers. */
  withinDeadline(
    timeoutMs: number,
    run: (signal: AbortSignal) => Promise<ContinuityProviderReply>
  ): Promise<
    | { readonly status: 'returned'; readonly reply: ContinuityProviderReply }
    | { readonly status: 'timeout' }
  >;
}

export type ContinuityWriterFailureReason =
  | 'invalid_limits'
  /** `previous` lacks a whole-number coveredThrough or isn't a saved continuity record. */
  | 'invalid_previous_record'
  | 'nothing_to_fold'
  | 'fold_over_budget'
  | 'no_qualified_writer'
  /** No fold finished within maxAttempts. A run that finished some folds returns them as written. */
  | 'attempt_limit'
  | 'admission_refused'
  | 'settlement_unavailable'
  | 'timeout'
  | 'provider_error'
  | 'partial_output'
  | 'unverified_model'
  | 'length_limit'
  | 'invalid_record'
  | 'record_size_unavailable'
  | 'condense_exhausted';

/** Entries the validator dropped from records: how many, and how many for each reason. */
export interface ContinuityDroppedEntries {
  readonly count: number;
  readonly reasons: Readonly<Partial<Record<ContinuityRecordRejection, number>>>;
}

export type ContinuityWriterResult =
  | {
      readonly status: 'written';
      readonly record: VerifiedContinuityRecord;
      /** The source sequence the next run continues after. Pass it back with the record as `previous`. */
      readonly coveredThrough: number;
      readonly servedModel: ContinuityWriterModelIdentity;
      readonly sizing: ContinuitySizing;
      readonly recordTokens: number;
      readonly attempts: number;
      /**
       * The invalid entries the validator dropped from the written folds' replies, their condense passes included.
       * Absent when none were.
       */
      readonly dropped?: ContinuityDroppedEntries;
    }
  | {
      /** The next fold, such as one message with framing and the previous record, is too big. */
      readonly status: 'failed';
      readonly reason: 'fold_over_budget';
      readonly attempts: number;
      /**
       * The most input any writer model reads in one call at that output allowance, in its tokens.
       * Zero when no writer model accepts that output allowance.
       */
      readonly maxInputTokens: number;
    }
  | {
      readonly status: 'failed';
      readonly reason: Exclude<ContinuityWriterFailureReason, 'fold_over_budget'>;
      readonly attempts: number;
    };

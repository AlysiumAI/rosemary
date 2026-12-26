/** Trusted host quote for one physical attempt. All amounts are whole accounting units. */
export interface SpendAttempt {
  readonly accountId: string;
  readonly conversationId: string;
  /** Stable across duplicate job deliveries and retries of one operation. */
  readonly deliveryId: string;
  readonly attemptId: string;
  /** Explicitly authorized retry of the latest attempt, never set on queue redelivery. */
  readonly retryOf?: string;
  readonly kind: 'answer' | 'writer' | 'tool' | 'retrieval';
  readonly routeId: string;
  readonly modelId: string;
  readonly priceVersion: string;
  /** Opaque identifier bound to the exact final request, e.g. a digest. */
  readonly requestId: string;
  /** Conservative charge for the entire attempt, including every billable component. */
  readonly maxUnits: number;
}

/** Only final measured usage, including an observed zero, can retire a dispatched hold. */
export type SpendUsage =
  | { readonly status: 'missing' }
  | { readonly status: 'estimated' | 'measured'; readonly units: number };

export type SpendEvent =
  | { readonly type: 'reserve' | 'dispatch' | 'cancel' }
  | { readonly type: 'report'; readonly usage: SpendUsage };

export type SpendDenial = 'limit_exceeded' | 'duplicate' | 'scope_mismatch' | 'quote_changed' | 'conflict';
export type SpendDecision = 'accepted' | SpendDenial;

/**
 * Commit each transition atomically and durably before returning accepted. Check scope and full quote,
 * deduplicate deliveries and attempt IDs, and enforce settled + outstanding + maxUnits <= limit.
 * Dispatch and cancellation compete for the same reserved state. Never release uncertain usage.
 */
export interface ConversationLedger {
  apply(attempt: SpendAttempt, event: SpendEvent): SpendDecision | PromiseLike<SpendDecision>;
}

export interface SpendRefusal {
  readonly status: 'refused';
  readonly reason: SpendDenial | 'ledger_unavailable' | 'invalid_attempt' | 'invalid_usage' | 'above_reservation';
}

export interface SpendReservation {
  readonly status: 'reserved';
  /** Only this callback may send. A throw leaves the full amount outstanding. */
  dispatch<T>(send: (attempt: SpendAttempt) => T | PromiseLike<T>): Promise<
    { status: 'dispatched'; value: T } | { status: 'uncertain'; reason: 'send_failed' } | SpendRefusal
  >;
  /** Only for a confirmed cancellation before dispatch. */
  cancel(): Promise<{ status: 'cancelled' } | SpendRefusal>;
}

export type SpendSettlement = { status: 'settled' } | { status: 'held'; reason: 'missing' | 'estimated' } | SpendRefusal;

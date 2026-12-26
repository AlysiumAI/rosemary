import type { MemoryInputCount, MemoryInputFailure, MemoryInputPlan, MemoryInputPolicy } from './input-policy.d.mts';
import type { ConversationLedger, SpendAttempt, SpendRefusal } from './conversation-spend.d.mts';

export interface MemoryWireRequest {
  readonly requestId: string;
  readonly url: string;
  readonly init: {
    readonly method: 'POST';
    readonly redirect: 'error';
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly signal?: AbortSignal | null;
  };
}

export interface MemoryVerification {
  /** Bind the count and quote to the inspected, final wire request. */
  readonly requestId: string;
  /** Current serving facts derived from the endpoint, headers and body. */
  readonly route: MemoryInputPolicy['route'];
  readonly maxOutputTokens: number;
  readonly count: MemoryInputCount;
  /** False for hidden routing, rewriting or retries. */
  readonly singleAttempt: boolean;
  /** Required with spend. Cover every possible charge for this request. */
  readonly maxUnits?: number;
}

export interface MemoryTransport {
  readonly url: string;
  readonly init: Pick<RequestInit, 'method' | 'headers' | 'signal'> & { readonly body: string };
  /** The same limits used for planning. For spending alone supply just the route. */
  readonly policy: Pick<MemoryInputPolicy, 'route' | 'maxInputTokens' | 'baseTierOnly'>;
  /** Preserve any tighter instance or model limit from the prepared turn. */
  readonly inputPlan?: MemoryInputPlan;
  /** Trusted synchronous local inspection. Return null if the final request cannot be verified. */
  readonly verify: (request: MemoryWireRequest) => MemoryVerification | null;
  readonly spend?: {
    readonly ledger: ConversationLedger;
    readonly attempt: Pick<SpendAttempt, 'accountId' | 'conversationId' | 'deliveryId' | 'attemptId' | 'retryOf' | 'kind'>;
  };
}

export type MemoryDispatch<T> =
  | { status: 'refused'; reason: MemoryInputFailure | SpendRefusal['reason'] | 'unverifiable_request' | 'input_overflow' | 'cancelled' }
  | { status: 'uncertain'; reason: 'send_failed'; attempt?: SpendAttempt }
  | { status: 'dispatched'; value: T; verifiedInputTokens: number; count: MemoryInputCount; attempt?: SpendAttempt };

/** One direct POST. Only send the supplied arguments, once. Settle the returned attempt from final usage. */
export declare function dispatchMemoryRequest<T>(
  options: MemoryTransport,
  send: (url: string, init: MemoryWireRequest['init']) => T | PromiseLike<T>
): Promise<MemoryDispatch<T>>;

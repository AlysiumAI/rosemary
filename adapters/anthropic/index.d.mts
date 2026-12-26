import type { PreparedTurn } from '@alysium/rosemary';
import type { ConversationLedger, MemoryTransport, MemoryVerification, MemoryWireRequest,
  SpendAttempt, SpendSettlement, SpendUsage } from '@alysium/rosemary/core';

export interface SearchAnswerOptions extends Pick<MemoryTransport, 'url' | 'policy' | 'verify'> {
  readonly turn: Extract<PreparedTurn, { status: 'ready' }>;
  readonly instructions?: string;
  readonly maxOutputTokens: number;
  readonly headers?: RequestInit['headers'];
  readonly signal?: AbortSignal;
  readonly spend: Pick<SpendAttempt, 'accountId' | 'conversationId' | 'deliveryId'> & { readonly ledger: ConversationLedger };
  /** Synchronous and repeatable. Grant only this exact, separately quoted continuation while authority is current. */
  readonly authorizeContinuation?: (wire: MemoryWireRequest, quote: MemoryVerification) => boolean;
  /** One direct POST per invocation, no retries, redirects or body rewrites. */
  readonly sendOnce: (url: string, init: MemoryWireRequest['init']) => Promise<Response>;
  /** Verify the final receipt and price all usage in ledger units. Unknown or estimated usage stops delivery. */
  readonly readUsage: (data: unknown, attempt: SpendAttempt) => SpendUsage;
  /** Optional host codec. Converted text must exactly match the native text blocks. */
  readonly readText?: (data: unknown) => string;
}

export interface SearchAnswerAttempt {
  readonly stage: 'initial' | 'followup' | 'continuation';
  readonly attempt: SpendAttempt;
  readonly usage: SpendUsage;
  readonly settlement: SpendSettlement;
  readonly outcome: string;
}

export type SearchAnswer = { readonly attempts: readonly SearchAnswerAttempt[] } & (
  | { readonly status: 'delivered'; readonly text: string;
      readonly messages: readonly { role: 'assistant' | 'tool'; content: unknown[] }[] }
  | { readonly status: 'undelivered'; readonly reason: string }
);

export declare function answerWithSearch(options: SearchAnswerOptions): Promise<SearchAnswer>;

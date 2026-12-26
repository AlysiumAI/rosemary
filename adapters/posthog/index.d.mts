import type { Memory, PreparedTurn, CompactResult, MemorySearchResult } from '../../src/index.mjs';

type Outcome = PreparedTurn | CompactResult | MemorySearchResult;

/** Absent measurements are unknown or inapplicable. No host or message identifiers. */
export type RosemaryProperties = {
  schema_version: 1;
  sdk_version: string;
  elapsed_ms: number;
  operation: 'prepareTurn' | 'compact' | 'search_conversation';
  status: Outcome['status'] | 'error';
  reason?: Extract<Outcome, { reason: string }>['reason'];
  history_size?: '0' | '1-10' | '11-100' | '101-1000' | '1001+';
  automatic_evidence?: boolean;
  record_due?: boolean;
  record_reused?: boolean;
  token_count?: 'estimated' | 'counted' | 'failed';
  estimated_input_tokens?: number;
  counted_conversation_tokens?: number;
  plan_count_kind?: 'exact' | 'upper_bound';
  plan_input_tokens?: number;
  writer_calls?: number;
  writer_input_tokens?: number;
  writer_output_tokens?: number;
};

export interface PostHogOptions {
  readonly enabled?: boolean;
  capture(event: 'rosemary_operation', properties: RosemaryProperties): unknown;
}

/** Wrap once at setup. Without capture, or with enabled: false, returns memory unchanged. */
export function withPostHog(memory: Memory, options?: PostHogOptions): Memory;

import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers';

/** @typedef {import('./index.mjs').RosemaryProperties} Properties */
/** @typedef {import('../../src/index.mjs').PreparedTurn} Turn */

const statuses = /** @type {const} */ (['ready', 'refused', 'saved', 'skipped', 'busy', 'stale', 'failed',
  'verified', 'unavailable', 'room_used']);
const reasons = /** @type {const} */ ([
  'invalid_turn', 'model_unavailable', 'required_input_overflow', 'budget_unavailable', 'invalid_recent_message_limit',
  'invalid_source_history', 'invalid_compaction_window', 'invalid_input_policy', 'route_unavailable',
  'price_unavailable', 'input_count_unavailable', 'compaction_off', 'nothing_to_fold', 'backing_off',
  'record_would_be_empty', 'invalid_limits', 'invalid_previous_record', 'fold_over_budget', 'no_qualified_writer',
  'attempt_limit', 'admission_refused', 'settlement_unavailable', 'timeout', 'provider_error', 'partial_output',
  'unverified_model', 'length_limit', 'invalid_record', 'record_size_unavailable', 'condense_exhausted',
  'store_failed', 'lock_failed', 'invalid_request', 'index_failed', 'read_failed',
]);

/** @param {unknown} value @returns {value is number} */
function count(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The SDK keeps the original suffix by reference. Compare only its first object, never the text.
 * @param {Properties} p
 * @param {import('../../src/index.mjs').PrepareTurnRequest} request
 * @param {Turn} turn
 */
function preparation(p, request, turn) {
  const bytes = turn.status === 'ready' ? turn.tools.search_conversation?.usage.resultBytes : undefined;
  if (count(bytes)) p.automatic_evidence = bytes > 0;
  const history = Object.getOwnPropertyDescriptor(request, 'history')?.value;
  if (Array.isArray(history)) {
    const n = history.length;
    p.history_size = n === 0 ? '0' : n <= 10 ? '1-10' : n <= 100 ? '11-100' : n <= 1000 ? '101-1000' : '1001+';
    if (turn.status === 'ready') {
      const length = turn.messages.length - 1 - Number(p.automatic_evidence === true);
      const first = Object.getOwnPropertyDescriptor(history, n - length);
      if (!length || length > n || (first && 'value' in first)) {
        p.record_reused = length > 0 && first?.value !== turn.messages[0];
      }
    }
  }
  const tokens = turn.inputPlan?.verifiedInputTokens;
  const kind = turn.inputPlan?.count?.kind;
  if (count(tokens) && (kind === 'exact' || kind === 'upper_bound')) {
    p.plan_count_kind = kind;
    p.plan_input_tokens = tokens;
  }
  if (turn.status !== 'ready') return;
  const { recordDue, estimatedInputTokens, tokenCount } = turn;
  if (typeof recordDue === 'boolean') p.record_due = recordDue;
  if (count(estimatedInputTokens)) p.estimated_input_tokens = estimatedInputTokens;
  const { status } = tokenCount;
  if (status === 'estimated' || status === 'failed' || status === 'counted') p.token_count = status;
  if (status === 'counted') {
    const measured = tokenCount.tokens;
    if (count(measured)) p.counted_conversation_tokens = measured;
  }
}

/** @param {Properties} p @param {import('../../src/index.mjs').CompactResult} job */
function compaction(p, job) {
  if (!('usage' in job)) return;
  const { calls, inputTokens, outputTokens } = job.usage;
  if (!count(calls)) return;
  p.writer_calls = calls;
  if (calls && count(inputTokens)) p.writer_input_tokens = inputTokens;
  if (calls && count(outputTokens)) p.writer_output_tokens = outputTokens;
}

/**
 * @param {import('../../src/index.mjs').Memory} memory
 * @param {import('./index.mjs').PostHogOptions} [options]
 * @returns {import('../../src/index.mjs').Memory}
 */
export function withPostHog(memory, options) {
  try {
    if (!options || (options.enabled ?? true) !== true || typeof options.capture !== 'function') return memory;
  } catch { return memory; }

  /**
   * @template {{status: string}} T
   * @param {Properties['operation']} operation
   * @param {() => Promise<T>} run
   * @param {(p: Properties, result: T) => void} [project]
   */
  function measure(operation, run, project) {
    const start = performance.now();
    /** @param {T} [result] */
    function finish(result) {
      const elapsed_ms = performance.now() - start;
      /** @type {Properties} */
      const p = { schema_version: 1, sdk_version: '1.0.0', operation, status: 'error', elapsed_ms };
      try {
        if (result) {
          const { status } = result;
          p.status = statuses.find(s => s === status) ?? 'error';
          if ('reason' in result) {
            const raw = result.reason;
            const reason = reasons.find(r => r === raw);
            if (reason) p.reason = reason;
          }
          project?.(p, result);
        }
      } catch { /* Keep the terminal outcome even if optional measurements are unavailable. */ }
      setImmediate(async () => {
        try { await options?.capture('rosemary_operation', p); } catch { /* Best effort. */ }
      }).unref();
    }
    try {
      const result = run();
      result.then(finish, () => finish());
      return result;
    } catch (error) {
      finish();
      throw error;
    }
  }

  return {
    prepareTurn: request => measure('prepareTurn', () => memory.prepareTurn(request),
      (p, turn) => preparation(p, request, turn)).then(turn => {
        try {
          if (turn.status !== 'ready') return turn;
          const tool = turn.tools.search_conversation;
          if (!tool) return turn;
          // Keep the SDK's serial executor and its live usage getter, even for parallel tool calls.
          return { ...turn, tools: { search_conversation: {
            description: tool.description, inputSchema: tool.inputSchema,
            get usage() { return tool.usage; },
            execute: input => measure('search_conversation', () => tool.execute(input)),
          } } };
        } catch { return turn; }
      }),
    compact: request => measure('compact', () => memory.compact(request), compaction),
  };
}

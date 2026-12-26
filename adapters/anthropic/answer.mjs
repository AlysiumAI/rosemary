import { dispatchMemoryRequest, settleConversationSpend } from '@alysium/rosemary/core';

/** @typedef {import('./index.mjs').SearchAnswerOptions} Options */
/** @typedef {import('./index.mjs').SearchAnswerAttempt} Attempt */
/** @typedef {import('./index.mjs').SearchAnswer} Answer */

const continuation = 'Answer the original question now using the existing search results. Do not call tools. If evidence is insufficient, say so.';

/** @typedef {Record<string, unknown>} Block */
/** @typedef {{id: string, input: {query: string}}} Call */
/** @typedef {{role: 'assistant' | 'user', content: unknown}} WireMessage */
/** @typedef {{role: 'assistant' | 'tool', content: unknown[]}} SavedMessage */

/** @param {unknown} value @returns {value is Block} */
function object(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} id @returns {id is string} */
function identifier(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id);
}

/** Convert only the supported SDK parts. Reject incomplete exchanges before funding a POST.
 * @param {readonly import('@alysium/rosemary').MemoryMessage[]} history */
function toMessages(history) {
  const messages = /** @type {WireMessage[]} */ ([]);
  const pending = new Map();
  if (history.at(-1)?.role !== 'user') return null;
  for (const { role, content } of history) {
    if (role === 'system' || (role === 'tool') !== Boolean(pending.size)) return null;
    if (role !== 'tool' && typeof content === 'string' && content.trim()) {
      messages.push({ role, content });
      continue;
    }
    if (!Array.isArray(content) || !content.length) return null;
    const blocks = [];
    for (const part of content) {
      if (!object(part)) return null;
      const { type, text, toolCallId: id, toolName: name, input, output } = part;
      if (role !== 'tool' && type === 'text' && typeof text === 'string' && text.trim()) {
        blocks.push({ type, text });
      } else if (role === 'assistant' && type === 'tool-call' && identifier(id) && identifier(name)
          && !pending.has(id) && object(input)) {
        pending.set(id, name);
        blocks.push({ type: 'tool_use', id, name, input });
      } else if (role === 'tool' && type === 'tool-result' && identifier(id) && pending.has(id)
          && pending.get(id) === name && object(output)) {
        const value = output.type === 'text' ? output.value : output.type === 'json' ? JSON.stringify(output.value) : null;
        if (typeof value !== 'string') return null;
        pending.delete(id);
        blocks.push({ type: 'tool_result', tool_use_id: id, content: value });
      } else return null;
    }
    if (role === 'tool' && pending.size) return null;
    messages.push({ role: role === 'tool' ? 'user' : role, content: blocks });
  }
  return messages;
}

/** @param {Block} data @param {Options['readText']} readText @param {import('@alysium/rosemary').MemorySearchTool} search */
function decode(data, readText, search) {
  const { content, stop_reason: reason } = data;
  if (!Array.isArray(content) || typeof reason !== 'string') return 'invalid_response';
  if (!['end_turn', 'stop_sequence', 'tool_use'].includes(reason)) return reason || 'invalid_response';
  const calls = /** @type {Call[]} */ ([]);
  const saved = [];
  let text = '';
  for (const block of content) {
    if (!object(block)) return 'unexpected_block';
    const { type, id, name, input, caller } = block;
    if (type === 'text' && typeof block.text === 'string') {
      text += block.text;
      if (block.text.trim()) saved.push({ type, text: block.text });
    } else if (type === 'tool_use' && reason === 'tool_use') {
      // Validate the entire batch before execution. Rosemary reserves four control replies.
      if (calls.length >= 4 || name !== 'search_conversation' || !identifier(id) ||
          (caller !== undefined && (!object(caller) || caller.type !== 'direct')) ||
          !object(input) || Object.keys(input).length !== 1) return 'invalid_search';
      const checked = search.inputSchema['~standard'].validate(input);
      if ('issues' in checked) return 'invalid_search';
      const { value } = checked;
      if (!value.query.trim() || calls.some(c => c.id === id || c.input.query.trim() === value.query.trim())) return 'invalid_search';
      calls.push({ id, input: value });
      saved.push({ type: 'tool-call', toolCallId: id, toolName: name, input });
    } else if (type === 'thinking' && typeof block.thinking === 'string' && typeof block.signature === 'string') {
      continue; // Keep the signed block only on the current wire exchange.
    } else if (type !== 'redacted_thinking' || typeof block.data !== 'string') return 'unexpected_block';
  }
  if (reason === 'tool_use' && !calls.length) return 'invalid_search';
  try {
    if (readText && readText(structuredClone(data)) !== text) return 'conversion_loss';
  } catch { return 'conversion_loss'; }
  return { content, calls, text, reason, saved };
}

/** @param {unknown} value @returns {value is number} */
function tokens(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** @param {Block} data @param {string} model @param {Set<string>} seen @param {number} maxInput @param {number} maxOutput */
function validReceipt(data, model, seen, maxInput, maxOutput) {
  if (data.type !== 'message' || data.role !== 'assistant' || data.model !== model || !object(data.usage) ||
      !identifier(data.id) || seen.has(data.id)) return false;
  const { input_tokens: input, output_tokens: output, cache_read_input_tokens: read = 0,
    cache_creation_input_tokens: write = 0, cache_creation: split } = data.usage;
  if (split != null && !object(split)) return false;
  const { ephemeral_5m_input_tokens: short = 0, ephemeral_1h_input_tokens: long = 0 } = split ?? {};
  if (!tokens(input) || !tokens(output) || !tokens(read) || !tokens(write) || !tokens(short) || !tokens(long) ||
      short + long > write || !(input + read + write) || input + read + write > maxInput || output > maxOutput) return false;
  seen.add(data.id);
  return true;
}

/** @param {Options} options @returns {Promise<Answer>} */
export async function answerWithSearch(options) {
  const { turn, instructions, maxOutputTokens, headers, signal, url, verify, authorizeContinuation, sendOnce,
    spend, readUsage, readText } = options;
  const { accountId, conversationId, deliveryId, ledger } = spend ?? {};
  const seen = new Set();
  const attempts = /** @type {Attempt[]} */ ([]);
  /** @param {string} reason */
  const stop = reason => ({ status: /** @type {const} */ ('undelivered'), reason, attempts });
  const search = turn?.tools?.search_conversation;
  if (turn?.status !== 'ready' || !search || typeof deliveryId !== 'string' || !deliveryId.trim() ||
      !ledger || typeof sendOnce !== 'function' || typeof readUsage !== 'function') return stop('invalid_turn');
  const policy = { ...options.policy, route: structuredClone(options.policy.route),
    maxInputTokens: Math.min(turn.maxInputTokens, options.policy.maxInputTokens ?? Infinity) };
  const model = policy.route.modelId === 'anthropic/claude-haiku-5.5' ? 'claude-haiku-5-5' : policy.route.modelId;
  if (!identifier(model)) return stop('unsupported_model');
  const base = { model, max_tokens: maxOutputTokens, ...(instructions && { system: instructions }),
    thinking: { type: 'adaptive' }, output_config: { effort: 'low' } };
  const tools = [{ name: 'search_conversation', description: search.description,
    input_schema: search.inputSchema['~standard'].jsonSchema.input({ target: 'draft-07' }) }];
  const messages = toMessages(structuredClone(turn.messages));
  if (!messages) return stop('unsupported_messages');
  const exchange = /** @type {SavedMessage[]} */ ([]);

  /** @param {Attempt['stage']} stage */
  const post = async (stage) => {
    const extra = stage === 'continuation';
    const body = JSON.stringify({ ...base, messages, tools, tool_choice: { type: stage === 'initial' ? 'auto' : 'none' } });
    const id = JSON.stringify([deliveryId, stage]);
    const sent = await dispatchMemoryRequest({ url, init: { method: 'POST', headers, body, signal }, policy, inputPlan: turn.inputPlan,
      spend: { ledger, attempt: { accountId, conversationId, deliveryId: id, attemptId: id, kind: 'answer' } },
      verify(wire) {
        const quote = verify(wire);
        if (!quote || quote.maxOutputTokens !== maxOutputTokens) return null;
        if (extra && authorizeContinuation?.(wire, quote) !== true) return null;
        return quote;
      },
    }, sendOnce);
    if (sent.status === 'refused') return sent.reason;
    if (!sent.attempt) return 'invalid_attempt';
    const attempt = sent.attempt;
    let usage = /** @type {Attempt['usage']} */ ({ status: 'missing' });
    let data = /** @type {Block | undefined} */ (undefined);
    try {
      if (sent.status === 'dispatched' && sent.value.status === 200 && !sent.value.redirected) {
        const raw = /** @type {unknown} */ (await sent.value.json());
        if (object(raw)) data = raw;
        if (data && validReceipt(data, base.model, seen, sent.verifiedInputTokens, maxOutputTokens)) {
          const receipt = readUsage(structuredClone(data), attempt);
          if (receipt?.status === 'measured' || receipt?.status === 'estimated')
            usage = { status: receipt.status, units: receipt.units };
        }
      }
    } catch { /* No confirmed bill. Retain the hold. */ }
    const settlement = await settleConversationSpend(ledger, attempt, usage);
    const empty = data?.stop_reason === 'end_turn' && Array.isArray(data.content) && !data.content.length;
    const outcome = !data ? 'send_failed' : empty ? 'empty' : typeof data.stop_reason === 'string' ? data.stop_reason : 'invalid_response';
    attempts.push({ stage, attempt, usage, settlement, outcome });
    if (signal?.aborted) return 'cancelled';
    if (!data) return 'send_failed';
    if (settlement.status !== 'settled') return 'usage_unverified';
    return decode(data, readText, search);
  };

  let result = await post('initial');
  if (typeof result === 'string') return stop(result);
  if (result.reason === 'tool_use') {
    const outputs = [];
    const results = [];
    let completed = true;
    for (const { id, input } of result.calls) {
      if (signal?.aborted) return stop('cancelled');
      let found;
      try { found = await search.execute(input); } catch { return stop('search_failed'); }
      if (found.status !== 'verified' && found.status !== 'unavailable') completed = false;
      outputs.push({ type: 'tool-result', toolCallId: id, toolName: 'search_conversation', output: { type: 'json', value: found } });
      results.push({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(found) });
    }
    messages.push({ role: 'assistant', content: result.content }, { role: 'user', content: results });
    exchange.push({ role: 'assistant', content: result.saved }, { role: 'tool', content: outputs });
    result = await post('followup');
    if (typeof result === 'string') return stop(result);
    if (completed && result.reason === 'end_turn' && !result.content.length && authorizeContinuation) {
      messages.push({ role: 'user', content: continuation });
      result = await post('continuation');
      if (typeof result === 'string') return stop(result);
    }
  }
  if (result.reason === 'tool_use') return stop('tool_use');
  if (!result.text.trim()) return stop('empty');
  return { status: 'delivered', text: result.text, messages: [...exchange, { role: 'assistant', content: result.saved }], attempts };
}

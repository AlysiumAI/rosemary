import { compactConversation, longestCompactionMs } from './compact-conversation.mjs';
import { createDefaultLock } from './default-lock.mjs';
import { BYTES_PER_TOKEN, createCountedTokenEstimator, defaultTokenEstimator, tokensForBytes } from './default-token-estimator.mjs';
import { isCurrent, matchesPrefix, prefixText, readSavedRecord, recordMessage, validRevision } from './memory-record.mjs';
import { resolveCorrections } from './corrections.mjs';
import { compactionThresholds, describeWindow, planMemoryTurn, verbatimTailStart } from './plan-memory-turn.mjs';
import { MIN_RESULT_BYTES, SEARCH_CONTROL_BYTES, SEARCH_TOOL_DEFINITION, createSearchTool, searchBeforeAnswer } from './search-tool.mjs';
import { userHistory } from './user-history.mjs';
import { resolveInputPolicy } from './input-policy.mjs';
import { fitInput } from './fit-input.mjs';

/** @typedef {import('../ports/contracts.d.mts').CheckpointLoadResult} CheckpointLoadResult */
/** @typedef {import('../ports/memory.d.mts').CompactResult} CompactResult */
/** @typedef {import('../ports/contracts.d.mts').MemorySourceEvent} MemorySourceEvent */
/** @typedef {import('../ports/contracts.d.mts').SourceHistoryGroup} SourceHistoryGroup */
/** @typedef {import('../ports/contracts.d.mts').TokenEstimatorPort<SourceHistoryGroup>} TokenEstimatorPort */
/** @typedef {import('../ports/memory.d.mts').MemoryEvent} MemoryEvent */
/** @typedef {import('../ports/memory.d.mts').MemoryMessage} MemoryMessage */
/** @typedef {import('../ports/memory.d.mts').MemoryRecordMessage} MemoryRecordMessage */
/** @typedef {import('../ports/memory.d.mts').MemoryOptions} MemoryOptions */
/** @typedef {import('../ports/memory.d.mts').MemoryRecordUnused} MemoryRecordUnused */
/** @typedef {import('../ports/memory.d.mts').Memory} Memory */
/** @typedef {import('../ports/model-facts.d.mts').ModelFactsResolver} ModelFactsResolver */

const OPTION_KEYS = new Set([
  'model', 'compaction', 'search', 'store', 'generate', 'lock', 'summaryCalls', 'searchIndex', 'onEvent', 'countTokens', 'maxMessages',
  'maxInputTokens', 'maxOutputTokens', 'models', 'economics', 'retryState',
]);
const COMPACTION_KEYS = new Set(['atPercent', 'atTokens', 'recordCharacters', 'verbatimUserTokens']);
// No system role: the system prompt travels as `instructions`, and AI SDK 7 refuses a system message among the messages.
const ROLES = new Set(['user', 'assistant', 'tool']);
// The planner loads a checkpoint only for a checkpointId. The store keeps one record per chat, so one ID names it.
const SAVED_RECORD = 'saved-record';
const invalidTurn = /** @type {const} */ ({ status: 'refused', reason: 'invalid_turn' });

/** @param {unknown} value @returns {value is Record<string, any>} */
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
/** @param {unknown} value */
const isMessage = (value) => isRecord(value) && ROLES.has(value.role);
/** @param {unknown} value */
const positiveCount = (value) => Number.isSafeInteger(value) && Number(value) > 0;

/**
 * The JSON the estimate reads. Binary data counts as the base64 text the AI SDK sends for it, where plain JSON would
 * write an ArrayBuffer as `{}` and a Uint8Array as one key per byte.
 * @this {any}
 * @param {string} key
 * @param {unknown} value
 */
function sentAs(key, value) {
  // Before toJSON, which turns a Buffer into a list of numbers.
  const original = this[key];
  return original instanceof ArrayBuffer || ArrayBuffer.isView(original) ? 'A'.repeat(4 * Math.ceil(original.byteLength / 3)) : value;
}

/**
 * One group per user message and what follows it, so a tool call stays with its result. Each message is numbered by
 * its position from 1, the count a record's coveredThrough uses, and a group by its last message, so a record that
 * covers part of a group leaves the group whole. Throws on content JSON can't hold.
 * @param {readonly MemoryMessage[]} messages
 * @returns {SourceHistoryGroup[]}
 */
function groupMessages(messages) {
  /** @type {{ sequence: number; events: MemorySourceEvent[] }[]} */
  const groups = [];
  messages.forEach((entry, index) => {
    // The planner checks each event's role; tool messages travel as assistant events.
    /** @type {MemorySourceEvent} */
    const event = { id: String(index + 1), sequence: index + 1, role: entry.role === 'user' ? 'user' : 'assistant', content: JSON.stringify(entry, sentAs) };
    if (entry.role === 'user' || groups.length === 0) {
      groups.push({ sequence: event.sequence, events: [event] });
    } else {
      const group = groups[groups.length - 1];
      group.sequence = event.sequence;
      group.events.push(event);
    }
  });
  return groups;
}

/**
 * Tells the app about a failure the SDK worked around. A throw or rejection from the app's onEvent changes nothing.
 * @param {((event: MemoryEvent) => unknown) | undefined} onEvent
 * @param {MemoryEvent} event
 */
function report(onEvent, event) {
  try {
    Promise.resolve(onEvent?.(event)).catch(() => {});
  } catch {
    // The app's monitoring must never break a turn or a job.
  }
}

// A count that takes longer is replaced by the estimate.
const COUNT_TIMEOUT_MS = 1_000;
const timedOut = Symbol('timed out');
/**
 * The app's count of these messages as JSON, or why it failed.
 * shortcut: a synchronous counter can't be interrupted, so a slow one holds the turn until it answers, and only then is
 * the late answer replaced by the estimate; a counter that can take that long belongs off the main thread.
 * @param {NonNullable<import('../ports/memory.d.mts').MemorySettings['countTokens']>} countTokens
 * @param {string} modelId
 * @param {unknown[]} messages
 * @returns {Promise<number | import('../ports/memory.d.mts').MemoryCountFailure>}
 */
async function count(countTokens, modelId, messages) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    const text = JSON.stringify(messages, sentAs);
    const started = performance.now();
    const answer = await Promise.race([
      countTokens({ modelId, text }),
      new Promise((resolve) => { timer = setTimeout(resolve, COUNT_TIMEOUT_MS, timedOut); }),
    ]);
    if (answer === timedOut || performance.now() - started > COUNT_TIMEOUT_MS) return 'timeout';
    // The text always holds the message, so a count of 0 can only come from a broken counter.
    return positiveCount(answer) ? /** @type {number} */ (answer) : 'invalid_count';
  } catch {
    return 'threw';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Due turns until the next attempt after consecutive failures, paid empty-record skips or paid calls whose save is refused.
 * The first retry is on the next due turn. A save resets the sequence.
 */
const RETRY_SPACING = [1, 2, 4, 8, 16];
/**
 * The most failing chats one memory keeps count of. Past it, the chat whose failure is oldest is forgotten, and its next
 * compact() tries at once.
 */
const MAX_FAILING_CHATS = 10_000;
/**
 * A failing chat, until a record is saved: its unsuccessful attempts in a row, the longest history a compact() has
 * passed since the last of them, and the due turns counted since it.
 * @typedef {{ failures: number; longestHistory: number; turns: number }} FailingChat
 */
/** @param {unknown} value @returns {value is FailingChat} */
const isFailingChat = (value) => isRecord(value) && positiveCount(value.failures)
  && Number.isSafeInteger(value.longestHistory) && value.longestHistory >= 0 && Number.isSafeInteger(value.turns) && value.turns >= 0;

/**
 * When a record is due and how big it may get, or null when compaction is off. It is on by default.
 * @param {MemoryOptions['compaction']} compaction
 * @returns {{ atPercent?: number; atTokens?: number; recordCharacters: number; verbatimUserTokens: number } | null}
 */
function compactionSettings(compaction = true) {
  if (compaction === false) return null;
  if (compaction === true) return compactionSettings({});
  if (!isRecord(compaction)) throw new TypeError('createChatMemory: compaction must be false, true or its settings, such as { atPercent: 80 }');
  const unknown = Object.keys(compaction).find((key) => !COMPACTION_KEYS.has(key));
  if (unknown !== undefined) throw new TypeError(`createChatMemory: "compaction.${unknown}" is not an option`);
  const { atPercent, atTokens, recordCharacters = 12_000, verbatimUserTokens = 12_000 } = compaction;
  if (atPercent !== undefined && !(Number.isInteger(atPercent) && atPercent >= 1 && atPercent <= 100))
    throw new TypeError('createChatMemory: compaction.atPercent must be a whole percentage from 1 to 100');
  if (atTokens !== undefined && !positiveCount(atTokens)) throw new TypeError('createChatMemory: compaction.atTokens must be a positive whole number of tokens');
  // A record is condensed past 125% of this, so at 25,600 it fills at most half of one rewrite's 64,000-character read.
  if (!(positiveCount(recordCharacters) && recordCharacters <= 25_600))
    throw new TypeError('createChatMemory: compaction.recordCharacters must be a whole number of characters from 1 to 25,600');
  if (!(Number.isSafeInteger(verbatimUserTokens) && verbatimUserTokens >= 0))
    throw new TypeError('createChatMemory: compaction.verbatimUserTokens must be a nonnegative whole number of tokens');
  return { atPercent, atTokens, recordCharacters, verbatimUserTokens };
}

/**
 * Each quotation is inside the record JSON string. Charge its escaped bytes during selection so the
 * renderer never has to rescan long histories or screen the same message multiple times to find a fit.
 * @param {MemoryRecordMessage} record
 * @param {string} prefix The exact serialized history verified against the saved record.
 * @param {number} through
 * @param {number} room
 */
function withUserHistory(record, prefix, through, room) {
  const history = JSON.parse(prefix);
  // A custom toJSON can replace a message, even with null. Only quote the checked representation.
  if (!Array.isArray(history) || !history.every(isMessage)) return { record, addedTokens: 0 };
  const encoder = new TextEncoder();
  const base = encoder.encode(JSON.stringify(record)).length;
  // A partially filled last token can take the first bytes of the block.
  const spare = (BYTES_PER_TOKEN - (base % BYTES_PER_TOKEN)) % BYTES_PER_TOKEN;
  /** @param {string} text */
  const size = text => encoder.encode(JSON.stringify(text)).length - 2;
  const quotes = userHistory(history, through, room * BYTES_PER_TOKEN + spare, size);
  if (!quotes) return { record, addedTokens: 0 };
  const addedTokens = tokensForBytes(base + size(quotes)) - tokensForBytes(base);
  const end = record.content.lastIndexOf('\n\n');
  return { record: { role: record.role, content: record.content.slice(0, end) + quotes + record.content.slice(end) }, addedTokens };
}

const utf8 = new TextEncoder();
/**
 * What a ready turn says it sent of the saved record: the messages it covers and the default estimate of its message,
 * quotes included, or null when the turn sends none.
 * @param {MemoryRecordMessage | undefined} record
 * @param {number} coveredThrough
 * @returns {import('../ports/memory.d.mts').MemorySentRecord | null}
 */
const sentRecord = (record, coveredThrough) => (record
  ? { coveredThrough, estimatedTokens: tokensForBytes(utf8.encode(JSON.stringify(record)).length) }
  : null);

/**
 * @param {MemoryOptions} options
 * @returns {Memory}
 */
export function createChatMemory(options) {
  if (!isRecord(options)) throw new TypeError('createChatMemory takes an options object with a model');
  const unknown = Object.keys(options).find((key) => !OPTION_KEYS.has(key));
  if (unknown !== undefined) throw new TypeError(`createChatMemory: "${unknown}" is not an option`);
  const { search: searchSetting = true, searchIndex, onEvent } = options;
  const { resultBytes = 8_192, beforeAnswer = true, ...otherSearch } = isRecord(searchSetting) ? searchSetting : {};
  if (typeof searchSetting !== 'boolean' && !isRecord(searchSetting) || Object.keys(otherSearch).length > 0)
    throw new TypeError('createChatMemory: search must be true, false or { resultBytes, beforeAnswer }');
  const search = searchSetting !== false;
  if (!(positiveCount(resultBytes) && resultBytes >= MIN_RESULT_BYTES))
    throw new TypeError(`createChatMemory: search.resultBytes must be a whole number of bytes, at least ${MIN_RESULT_BYTES}`);
  if (typeof beforeAnswer !== 'boolean') throw new TypeError('createChatMemory: search.beforeAnswer must be true or false');
  if (searchIndex !== undefined && !(typeof searchIndex?.searchCandidates === 'function' && typeof searchIndex.readSource === 'function'))
    throw new TypeError('createChatMemory: searchIndex must have searchCandidates and readSource functions');
  const { store, generate, lock, summaryCalls } = options;
  if (store !== undefined && !(typeof store?.get === 'function' && typeof store.save === 'function'))
    throw new TypeError('createChatMemory: store must have get and save functions');
  if (store?.getHistoryRevision !== undefined && typeof store.getHistoryRevision !== 'function')
    throw new TypeError('createChatMemory: store.getHistoryRevision must be a function');
  if (generate !== undefined && typeof generate !== 'function')
    throw new TypeError('createChatMemory: generate must be a function, such as (request) => generateText(request)');
  if (lock !== undefined && !(typeof lock?.reserve === 'function' && typeof lock.release === 'function'))
    throw new TypeError('createChatMemory: lock must have reserve and release functions');
  if (summaryCalls !== undefined && !(typeof summaryCalls?.approve === 'function' && typeof summaryCalls.report === 'function'))
    throw new TypeError('createChatMemory: summaryCalls must have approve and report functions');
  if (onEvent !== undefined && typeof onEvent !== 'function') throw new TypeError('createChatMemory: onEvent must be a function');
  const { retryState } = options;
  if (retryState !== undefined && !(typeof retryState?.get === 'function' && typeof retryState.set === 'function'))
    throw new TypeError('createChatMemory: retryState must have get and set functions');
  const { countTokens } = options;
  if (countTokens !== undefined && typeof countTokens !== 'function')
    throw new TypeError('createChatMemory: countTokens must be a function, ({ modelId, text }) => number');
  const { model, maxMessages, maxInputTokens, maxOutputTokens: replyReserve, economics } = options;
  if (typeof model !== 'string' || model === '') throw new TypeError("createChatMemory: model must be a model ID, such as 'anthropic/claude-haiku-5.5'");
  const compaction = compactionSettings(options.compaction);
  // Compaction and search are on by default, and one error names everything they still need.
  const compactionNeeds = compaction
    ? [store === undefined && 'store (where the app keeps records)', generate === undefined && "generate (the app's model call)"].filter(Boolean)
    : [];
  const needs = [
    ...(compactionNeeds.length ? [`compaction needs ${compactionNeeds.join(' and ')}; add ${compactionNeeds.length > 1 ? 'them' : 'it'} or set compaction: false.`] : []),
    ...(search && searchIndex === undefined ? ["search needs a searchIndex, the app's message index; add one or set search: false."] : []),
  ];
  if (needs.length) throw new Error(`createChatMemory: ${needs.join(' ')}`);
  if (maxMessages !== undefined && !(Number.isSafeInteger(maxMessages) && maxMessages >= 0))
    throw new TypeError('createChatMemory: maxMessages must be a whole number of messages');
  if (maxInputTokens !== undefined && !positiveCount(maxInputTokens))
    throw new TypeError('createChatMemory: maxInputTokens must be a positive whole number of tokens');
  if (replyReserve !== undefined && !positiveCount(replyReserve))
    throw new TypeError('createChatMemory: maxOutputTokens must be a positive whole number of tokens');
  const maxOutputTokens = replyReserve ?? 0;
  if (options.models !== undefined && typeof options.models?.resolve !== 'function')
    throw new TypeError('createChatMemory: models must be a createModelFacts() resolver');
  // One resolver per memory, made at its first turn, so `/core` loads the model facts only for apps that use them. A
  // new resolver per turn would refetch the Gateway list every turn once the shipped copy is a day old.
  /** @type {Promise<ModelFactsResolver> | undefined} */
  let resolver = options.models && Promise.resolve(options.models);
  // Reserve results and control replies alongside the tool definition. Counted turns keep one token per byte.
  const searchBytes = resultBytes + SEARCH_CONTROL_BYTES;
  const searchTokens = search
    ? defaultTokenEstimator.estimateInputTokens({ modelId: model, requiredInput: SEARCH_TOOL_DEFINITION, history: [] }) + tokensForBytes(searchBytes)
    : 0;
  const countedSearchTokens = search ? new TextEncoder().encode(SEARCH_TOOL_DEFINITION).length + searchBytes : 0;

  /** The model's facts, or null when no source knows it or the lookup fails. */
  async function lookUp() {
    try {
      resolver ??= import('../models/model-facts.mjs').then(({ createModelFacts }) => createModelFacts());
      const facts = await (await resolver).resolve(model);
      return facts.status === 'ready' ? facts.models[0] : null;
    } catch {
      return null;
    }
  }

  /**
   * @param {{economics?: MemoryOptions['economics']}} input
   * @param {import('../ports/model-facts.d.mts').ModelFacts} facts
   */
  function policyFor(input, facts) {
    try {
      const request = input.economics;
      if (economics === undefined && request === undefined) return undefined;
      if (facts.modelId !== model || facts.ceilingState !== 'verified') return 'route_unavailable';
      return resolveInputPolicy({ instance: economics, request, model, contextWindowTokens: Number(facts.contextWindowTokens),
        maxInputTokens, maxOutputTokens });
    } catch {
      return 'invalid_input_policy';
    }
  }

  /**
   * The limits a turn plans within, for the model's window.
   * @param {number} contextWindowTokens
   * @param {number} [searchRoom] What the hard limit keeps for search: the estimated room, or the counted one.
   * @param {number} [ceiling] Optional per-turn ceiling.
   */
  function limitsFor(contextWindowTokens, searchRoom = searchTokens, ceiling = maxInputTokens) {
    const modelLimit = contextWindowTokens - maxOutputTokens;
    const limit = Math.min(modelLimit, ceiling ?? Infinity);
    if (!compaction) return { limit, turnLimits: { mode: /** @type {const} */ ('recent'), maxInputTokens: limit - searchRoom } };
    // Beside each record, the newest whole groups within a third of the lowest threshold stay word for word, unless
    // maxMessages says how many messages stay. The lowest threshold is the planner's, before any raise, on the hard limit
    // the search room leaves.
    const [lowest] = compactionThresholds(limit - searchRoom, compaction.atTokens, compaction.atPercent);
    const verbatimTailTokens = Math.floor(lowest.tokens / 3);
    return { limit, verbatimTailTokens, turnLimits: {
      // The search room comes off both limits, so the window report describes the room left for messages.
      mode: /** @type {const} */ ('compaction'), maxInputTokens: (ceiling ?? modelLimit) - searchRoom, modelMaxInputTokens: modelLimit - searchRoom,
      compactionWindow: compaction.atTokens, compactionPercentOfLimit: compaction.atPercent, verbatimTailTokens,
    } };
  }

  /** One job per chat: the app's lock, or the default, whose lease lapses after a job's longest time. */
  const chatLock = lock ?? (compaction && createDefaultLock(longestCompactionMs(compaction.recordCharacters)));
  /**
   * Each chat backing off until a record is saved.
   * @type {Map<string, FailingChat>}
   */
  const failing = new Map();
  /**
   * The chat's backoff: the app's retryState when it has one and answers, otherwise this memory's own count.
   * @param {string} retryKey @param {import('../ports/memory.d.mts').MemoryRetryKey} key
   * @returns {Promise<FailingChat | undefined>}
   */
  async function readFailing(retryKey, key) {
    if (retryState) {
      try {
        const saved = await retryState.get(key);
        if (saved === null) return undefined;
        if (isFailingChat(saved)) return { failures: saved.failures, longestHistory: saved.longestHistory, turns: saved.turns };
      } catch {
        // A failed read falls back to this memory's count.
      }
    }
    const own = failing.get(retryKey);
    return own && { ...own };
  }
  /**
   * Keeps the chat's backoff, or clears it with null, here and in the app's retryState. A failed write changes nothing.
   * @param {string} retryKey @param {import('../ports/memory.d.mts').MemoryRetryKey} key @param {FailingChat | null} chat
   */
  async function writeFailing(retryKey, key, chat) {
    // Set last, so the chat whose failure is oldest is the first forgotten.
    failing.delete(retryKey);
    if (chat) {
      failing.set(retryKey, { ...chat });
      if (failing.size > MAX_FAILING_CHATS) failing.delete(/** @type {string} */ (failing.keys().next().value));
    }
    try {
      await retryState?.set(key, chat && { ...chat });
    } catch {
      // The app's store of retry state must never break a job.
    }
  }
  const noUsage = Object.freeze({ calls: 0, inputTokens: 0, outputTokens: 0 });
  /**
   * A group's own estimate, as the planner's raise floor measures it.
   * @param {SourceHistoryGroup} group
   */
  const groupTokens = (group) => defaultTokenEstimator.estimateInputTokens({ modelId: model, requiredInput: '', history: [group] })
    - defaultTokenEstimator.estimateInputTokens({ modelId: model, requiredInput: '', history: [] });

  /**
   * compact()'s work, before its event.
   * @param {unknown} request
   * @returns {Promise<CompactResult>}
   */
  async function writeNextRecord(request) {
    if (!compaction || !store || !generate || !chatLock) return { status: 'skipped', reason: 'compaction_off' };
    /** @type {CompactResult} */
    const invalid = { status: 'failed', reason: 'invalid_request', usage: noUsage };
    if (!isRecord(request)) return invalid;
    const { conversationId, history, historyRevision, recordEnds } = request;
    if (!validRevision(store, historyRevision)) return invalid;
    if (typeof conversationId !== 'string' || conversationId === '' || !Array.isArray(history) || !history.every(isMessage)) return invalid;
    if (recordEnds !== undefined && !(Array.isArray(recordEnds) && recordEnds.every((end) => Number.isSafeInteger(end) && end > 0))) return invalid;
    let groups;
    try {
      groups = groupMessages(history);
    } catch {
      return invalid;
    }
    const retryKey = JSON.stringify([conversationId, historyRevision]);
    /** @type {import('../ports/memory.d.mts').MemoryRetryKey} */
    const key = { conversationId, historyRevision: historyRevision ?? null };
    const failingChat = await readFailing(retryKey, key);
    if (failingChat) {
      // The app runs compact() after each due turn's reply, so one with a longer history than any since the failure is the
      // next due turn's; a repeat with the same history isn't.
      if (history.length > failingChat.longestHistory) {
        failingChat.longestHistory = history.length;
        failingChat.turns += 1;
        await writeFailing(retryKey, key, failingChat);
      }
      if (failingChat.turns < RETRY_SPACING[Math.min(failingChat.failures, RETRY_SPACING.length) - 1]) return { status: 'skipped', reason: 'backing_off' };
    }
    let saved = false;
    let called = false;
    const facts = await lookUp();
    /** @type {CompactResult} */
    let result = { status: 'failed', reason: 'model_unavailable', usage: noUsage };
    if (facts) {
      // Fold every message before the tail that stays word for word beside the record, the same tail the next turns'
      // raise floor counts. The chat model's window sets that tail; the SDK's summary model sizes the record.
      const policy = policyFor(request, facts);
      if (typeof policy === 'string') return invalid;
      const { verbatimTailTokens } = limitsFor(Number(facts.contextWindowTokens), policy ? 0 : searchTokens, policy?.limits.maxInputTokens);
      const tailStart = verbatimTailStart(groups, { recentMessageLimit: maxMessages, verbatimTailTokens }, groupTokens);
      result = await compactConversation({
        conversationId, history, historyRevision, recordEnds, tailAfter: tailStart > 0 ? groups[tailStart - 1].sequence : 0,
        recordCharacters: compaction.recordCharacters,
      }, {
        store, lock: chatLock, summaryCalls,
        generate(summary) {
          called = true;
          return generate(summary);
        },
        onSave(dropped) {
          // A saved record resets the chat's spacing.
          saved = true;
          if (dropped) report(onEvent, { type: 'record_entries_dropped', conversationId, count: dropped.count, reasons: dropped.reasons });
        },
      });
    }
    // Preserving the prior record after a paid write, or a paid write the store refused, still left this fold for the next job.
    if (result.status === 'failed' || (result.status === 'stale' && called)
      || (result.status === 'skipped' && result.reason === 'record_would_be_empty' && result.usage.calls > 0)) {
      // A fold saved before the failure restarts the count, as does another job's save, which cleared it meanwhile.
      const cleared = saved || (failingChat && !await readFailing(retryKey, key));
      const failures = (cleared ? 0 : failingChat?.failures ?? 0) + 1;
      await writeFailing(retryKey, key, { failures, longestHistory: history.length, turns: 0 });
    } else if (saved && (failingChat || retryState)) {
      await writeFailing(retryKey, key, null);
    }
    return result;
  }

  return {
    /**
     * @template {MemoryMessage} Message
     * @param {import('../ports/memory.d.mts').PrepareTurnRequest<Message>} turn
     * @returns {Promise<import('../ports/memory.d.mts').PreparedTurn<Message>>}
     */
    async prepareTurn(turn) {
      if (!isRecord(turn)) return invalidTurn;
      const { conversationId, instructions, history, message, historyRevision } = turn;
      if (typeof conversationId !== 'string' || conversationId === '' || instructions !== undefined && typeof instructions !== 'string'
        || !Array.isArray(history) || !history.every(isMessage) || !isMessage(message) || !validRevision(store, historyRevision)) return invalidTurn;
      // A message that isn't the user's continues the exchange since the last user message, which then goes with it.
      const start = message.role === 'user' ? history.length : Math.max(0, history.map(({ role }) => role).lastIndexOf('user'));
      const system = instructions ? [{ role: 'system', content: instructions }] : [];
      let requiredInput, groups;
      try {
        requiredInput = JSON.stringify([...system, ...history.slice(start), message], sentAs);
        groups = groupMessages(history.slice(0, start));
      } catch {
        return invalidTurn;
      }

      const facts = await lookUp();
      if (!facts) return { status: 'refused', reason: 'model_unavailable' };
      const contextWindowTokens = Number(facts.contextWindowTokens);
      const policy = policyFor(turn, facts);
      if (typeof policy === 'string') return { status: 'refused', reason: policy };
      const { limit } = limitsFor(contextWindowTokens);
      /** One store read per turn, which a counted plan shares. @type {Promise<CheckpointLoadResult> | undefined} */
      let loaded;
      /** @type {string | undefined} */
      let matchedPrefix;
      /** @type {string | undefined} */
      let projectedHistory;
      /** @type {import('../ports/continuity-record.d.mts').VerifiedContinuityRecord | undefined} */
      let loadedRecord;
      /** @returns {Promise<CheckpointLoadResult>} The saved record as the message the turn would send. Throws on a failed store. */
      const loadRecord = () => (loaded ??= (async () => {
        const saved = await readSavedRecord(await store?.get(conversationId), { conversationId, history, historyRevision });
        if (!saved) return /** @type {const} */ ({ status: 'missing' });
        if (!saved.record) return /** @type {const} */ ({ status: 'stale' });
        matchedPrefix = saved.prefix;
        loadedRecord = saved.record;
        // A failed save leaves a valid prefix. Project later corrections before sizing,
        // without advancing coverage or trusting a retrieved passage as a source.
        if (saved.record.entries.some(entry => !('claim' in entry))) {
          const { current, changes } = resolveCorrections(saved.record.entries, history, history.length);
          loadedRecord = { ...saved.record, entries: [...saved.record.entries.filter(current), ...changes] };
          if (changes.length) projectedHistory = prefixText(history, history.length);
        }
        return /** @type {const} */ ({
          status: 'ready',
          checkpoint: { id: SAVED_RECORD, coveredThrough: saved.coveredThrough, record: JSON.stringify(recordMessage(loadedRecord, saved.coveredThrough, search)) },
        });
      })());
      /**
       * @param {TokenEstimatorPort} estimator
       * @param {number} searchRoom What the hard limit keeps for search.
       * @param {boolean} [withRecord] Whether the plan may send the saved record.
       */
      const planWith = (estimator, searchRoom, withRecord = true) => {
        const { turnLimits } = limitsFor(contextWindowTokens, searchRoom, policy?.limits.maxInputTokens);
        return planMemoryTurn(
          {
            conversationId, modelId: model, requiredInput, history: groups, recentMessageLimit: maxMessages, ...turnLimits,
            ...(turnLimits.mode === 'compaction' && withRecord && { checkpointId: SAVED_RECORD }),
          },
          // The record counts as the whole message it goes out as, as each history message does.
          { estimator, checkpoints: { load: loadRecord } }
        );
      };

      // A late read must not reach a counter. Check again after external counting and search.
      const historyIsCurrent = async (through = 0) => {
        if (historyRevision && store && !await isCurrent(store, conversationId, historyRevision)) return false;
        if (projectedHistory && !matchesPrefix(history, history.length, projectedHistory)) return false;
        return !through || matchesPrefix(history, through, matchedPrefix);
      };
      if (policy) {
        // A strict turn uses its own route and counter for both scheduling and admission.
        const saved = compaction ? await loadRecord().catch(() => null) : undefined;
        const checkpoint = saved?.status === 'ready' ? saved.checkpoint : undefined;
        const record = checkpoint && /** @type {MemoryRecordMessage} */ (JSON.parse(checkpoint.record));
        const prefix = matchedPrefix;
        const cap = policy.limits.maxInputTokens;
        // Select the same tail compact() keeps, then price it on the active route.
        const [threshold] = compactionThresholds(cap, compaction?.atTokens, compaction?.atPercent);
        const tail = verbatimTailStart(groups, { recentMessageLimit: maxMessages,
          verbatimTailTokens: Math.floor(threshold.tokens / 3) }, groupTokens);
        const fitted = await fitInput({
          policy, turn, maxOutputTokens, requiredInput, groups, start, search,
          schedule: compaction ? { tail, threshold: threshold.tokens } : undefined,
          historyIsCurrent: () => historyIsCurrent(checkpoint?.coveredThrough),
          first: maxMessages === undefined ? 0 : verbatimTailStart(groups, { recentMessageLimit: maxMessages }, groupTokens),
          source: checkpoint && record && prefix && compaction ? {
            through: checkpoint.coveredThrough, message: record, maxQuotes: compaction.verbatimUserTokens,
            quote: (through, room) => withUserHistory(record, prefix, through, room),
          } : undefined,
          retrieve: search && beforeAnswer && searchIndex && message.role === 'user'
            ? (shown, withRecord) => searchBeforeAnswer({ conversationId, searchIndex, message, shown,
              record: withRecord ? loadedRecord : undefined, roomBytes: Math.floor(resultBytes / 2), onEvent })
            : undefined,
        });
        if (fitted.reason !== undefined) return { status: 'refused', ...fitted };
        const { messages, inputPlan } = fitted;
        if (!fitted.record && compaction && saved?.status !== 'missing') {
          report(onEvent, { type: 'record_unused', conversationId,
            reason: checkpoint ? 'checkpoint_over_budget' : saved?.status === 'stale' ? 'checkpoint_stale' : 'checkpoint_unavailable' });
        }
        let compactionWindow;
        if (compaction && fitted.conversationTokens !== undefined) {
          compactionWindow = describeWindow(cap, cap === inputPlan.modelInputTokens ? 'model_limit' : 'host_budget',
            compaction.atTokens, compaction.atPercent ?? 80, fitted.floorTokens ?? 0, fitted.conversationTokens);
        }
        return { status: 'ready', messages, inputPlan, estimatedInputTokens: inputPlan.estimatedInputTokens,
          record: sentRecord(fitted.record, checkpoint?.coveredThrough ?? 0), omittedMessages: inputPlan.omitted.historyMessages,
          tokenCount: { status: 'estimated' }, maxInputTokens: inputPlan.maxInputTokens,
          priceStep: policy.route.priceStep, recordDue: !!compaction && (compactionWindow?.due ?? true),
          ...(compactionWindow && { compactionWindow }),
          tools: search && searchIndex ? { search_conversation: createSearchTool({ conversationId, searchIndex, resultBytes,
            beforeAnswerBytes: fitted.evidence?.bytes ?? 0, onEvent }) } : {} };
      }
      let plan = await planWith(defaultTokenEstimator, searchTokens);
      const planIsCurrent = () => historyIsCurrent(plan.status === 'ready' && plan.mode === 'compaction' ? plan.checkpoint.coveredThrough : 0);
      if ((countTokens || search) && !await planIsCurrent()) return invalidTurn;
      const estimated = plan;
      /** @type {import('../ports/memory.d.mts').MemoryTokenCount} */
      let tokenCount = { status: 'estimated' };
      // The count measures what the estimate's plan would send in full: with the record, the record, every message it
      // doesn't fully cover and the required input; without, all of the history and the required input.
      const withRecord = plan.status === 'ready' && plan.mode === 'compaction';
      const recordCheckpoint = plan.status === 'ready' && plan.mode === 'compaction' ? plan.checkpoint : undefined;
      const uncovered = recordCheckpoint ? groups.filter((group) => group.sequence > recordCheckpoint.coveredThrough) : groups;
      const conversation = { modelId: model, requiredInput, history: uncovered, ...(recordCheckpoint && { checkpoint: recordCheckpoint }) };
      // What a counted turn leaves for messages. shortcut: a provider's own instructions for tools (a few hundred tokens
      // on some) aren't counted; the search room's 1 token per byte usually covers them, else lower maxInputTokens.
      const countedRoom = limit - countedSearchTokens;
      // A turn counts at most once: when the estimate says a record is due or messages would be dropped (the message
      // too, which it refuses), and only while even the largest overestimate measured, 2.42×, could make the whole fit.
      const worthCounting = plan.status === 'ready' ? plan.compactionWindow?.due || plan.selection.state === 'budget_limited'
        : plan.reason === 'required_input_overflow';
      const whole = countTokens && worthCounting ? defaultTokenEstimator.estimateInputTokens(conversation) : Infinity;
      if (countTokens && whole * 100 <= 242 * countedRoom) {
        const sent = recordCheckpoint
          ? [...system, JSON.parse(recordCheckpoint.record), ...history.slice(uncovered[0] ? uncovered[0].events[0].sequence - 1 : start), message]
          : [...system, ...history, message];
        const counted = await count(countTokens, model, sent);
        if (typeof counted === 'number') {
          const fits = counted <= countedRoom;
          tokenCount = { status: 'counted', tokens: counted, fits };
          // A count that fits plans on its own scale and sends everything. So does a count above the estimate, which
          // ran low: the turn then drops more of the oldest messages, unless that plan would refuse it, as a count never
          // does. A count at or below the estimate that doesn't fit leaves the estimate's own plan. The counted plan
          // sends the record only when the count measured it, so nothing is measured on a scale it wasn't counted on.
          if (fits || counted > whole) {
            const scaled = await planWith(createCountedTokenEstimator(counted, conversation), countedSearchTokens, withRecord);
            if (fits || scaled.status === 'ready') plan = scaled;
          }
        } else {
          // A failed count never breaks the turn: the estimate decides, and onEvent hears why.
          tokenCount = { status: 'failed', reason: counted };
          report(onEvent, { type: 'count_failed', reason: counted, conversationId });
        }
      }
      if (plan.status === 'refused') return { status: 'refused', reason: plan.reason };
      // No record yet is normal. A turn that leaves a saved record out says why: the counted plan's reason when the record
      // no longer fits on the count's scale, otherwise the estimate's. The front door's load never answers revoked.
      const unused = plan.mode === 'compaction' ? undefined : [plan, estimated]
        .map((each) => (each.status === 'ready' && each.mode === 'fallback' && each.fallbackReason !== 'checkpoint_missing' ? each.fallbackReason : undefined))
        .find(Boolean);
      if (unused) report(onEvent, { type: 'record_unused', reason: /** @type {MemoryRecordUnused} */ (unused), conversationId });
      // The planner keeps the newest whole groups it was given; the first one's first event is the first message kept.
      const [first] = /** @type {readonly SourceHistoryGroup[]} */ (plan.history);
      const keptFrom = first ? first.events[0].sequence - 1 : start;
      const kept = history.slice(keptFrom);
      // A turn that leaves older messages out first searches them for the user's message, within half the search room.
      // The passages go just before the message, so the record, the history and the message stay as they are.
      // With search.beforeAnswer false it doesn't search, and the tool keeps the whole room.
      const searched = search && beforeAnswer && searchIndex && message.role === 'user' && kept.length < history.length
        ? await searchBeforeAnswer({ conversationId, searchIndex, message, shown: [...kept, message],
          record: plan.mode === 'compaction' ? loadedRecord : undefined, roomBytes: Math.floor(resultBytes / 2), onEvent })
        : null;
      if (!await planIsCurrent()) return invalidTurn;
      let estimatedInputTokens = plan.estimatedInputTokens;
      let record;
      if (plan.mode === 'compaction') {
        record = /** @type {MemoryRecordMessage} */ (JSON.parse(plan.checkpoint.record));
        const through = Math.min(plan.checkpoint.coveredThrough, keptFrom);
        const priceLimit = facts.priceStep.state === 'threshold' ? facts.priceStep.threshold - 1 : Infinity;
        const room = Math.min(compaction?.verbatimUserTokens ?? 0, Math.min(limit, priceLimit) - searchTokens - estimatedInputTokens);
        // An attempted count used the original record. Changing it would require a second, potentially paid call.
        if (tokenCount.status === 'estimated' && through > 0 && room > 0 && matchedPrefix) {
          const quoted = withUserHistory(record, matchedPrefix, through, room);
          record = quoted.record;
          estimatedInputTokens += quoted.addedTokens;
        }
      }
      return {
        status: 'ready',
        messages: [
          ...(record ? [record] : []),
          ...kept,
          ...(searched ? [searched.message] : []),
          message,
        ],
        estimatedInputTokens,
        record: sentRecord(record, plan.mode === 'compaction' ? plan.checkpoint.coveredThrough : 0),
        // Every history message the turn doesn't send word for word, the record's included.
        omittedMessages: keptFrom,
        tokenCount,
        maxInputTokens: limit,
        priceStep: facts.priceStep,
        // An estimate the planner couldn't price (due: null) makes no record due.
        recordDue: plan.compactionWindow?.due === true,
        ...(plan.compactionWindow && { compactionWindow: plan.compactionWindow }),
        // The tool's replies get the room the search before the answer left.
        tools: search && searchIndex ? { search_conversation: createSearchTool({ conversationId, searchIndex, resultBytes, beforeAnswerBytes: searched?.bytes ?? 0, onEvent }) } : {},
      };
    },

    /** @param {import('../ports/memory.d.mts').CompactRequest} request */
    async compact(request) {
      const result = await writeNextRecord(request);
      if (result.status === 'failed') {
        report(onEvent, {
          type: 'compaction_failed', reason: result.reason, conversationId: isRecord(request) && typeof request.conversationId === 'string' ? request.conversationId : '',
          ...(result.reason === 'fold_over_budget' && { maxInputTokens: result.maxInputTokens }),
        });
      }
      return result;
    },
  };
}

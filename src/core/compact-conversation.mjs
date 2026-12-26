import { prepareContinuitySnapshot } from './continuity-record/prepare-continuity-snapshot.mjs';
import { correctionsToCarry, currentCitations, resolveCorrections } from './corrections.mjs';
import { createContinuitySizer } from './continuity-record/size-continuity-fold.mjs';
import { droppedEntries, writePlannedRecord } from './continuity-record/write-continuity-record.mjs';
import { CONTINUITY_WRITER_PROMPT } from './continuity-record/writer-prompt.mjs';
import { BYTES_PER_TOKEN, defaultTokenEstimator, tokensForBytes } from './default-token-estimator.mjs';
import { isCurrent, matchesPrefix, prefixText, readSavedRecord, savedRecordText } from './memory-record.mjs';

/** @typedef {import('../ports/continuity-record.d.mts').ContinuityRecordRejection} ContinuityRecordRejection */
/** @typedef {Partial<Record<ContinuityRecordRejection, number>>} DroppedReasons */
/** @typedef {import('../ports/continuity-record.d.mts').ContinuityTranscriptRow} ContinuityTranscriptRow */
/** @typedef {import('../ports/continuity-record.d.mts').ContinuityFoldUnit} ContinuityFoldUnit */
/** @typedef {import('../ports/continuity-record.d.mts').VerifiedContinuityRecord} VerifiedContinuityRecord */
/** @typedef {VerifiedContinuityRecord['entries'][number]} Entry */
/** @typedef {import('../ports/continuity-sizing.d.mts').ContinuityTokenEstimator} ContinuityTokenEstimator */
/** @typedef {import('../ports/continuity-sizing.d.mts').ContinuityTokenPart} ContinuityTokenPart */
/** @typedef {import('../ports/continuity-writer.d.mts').ContinuityProviderReply} ContinuityProviderReply */
/** @typedef {import('../ports/continuity-writer.d.mts').ContinuityProviderUsage} ContinuityProviderUsage */
/** @typedef {import('../ports/continuity-writer.d.mts').ContinuityWriterPorts} ContinuityWriterPorts */
/** @typedef {import('../ports/memory.d.mts').CompactResult} CompactResult */
/** @typedef {import('../ports/memory.d.mts').MemoryCompactionFailure} MemoryCompactionFailure */
/** @typedef {import('../ports/memory.d.mts').MemoryDroppedEntries} MemoryDroppedEntries */
/** @typedef {import('../ports/memory.d.mts').MemoryGenerate} MemoryGenerate */
/** @typedef {import('../ports/memory.d.mts').MemoryLock} MemoryLock */
/** @typedef {import('../ports/memory.d.mts').MemoryMessage} MemoryMessage */
/** @typedef {import('../ports/memory.d.mts').MemoryRecordStore} MemoryRecordStore */
/** @typedef {import('../ports/memory.d.mts').MemorySummaryCall} MemorySummaryCall */
/** @typedef {import('../ports/memory.d.mts').MemorySummaryCalls} MemorySummaryCalls */

/**
 * The SDK's own summary model, which writes every record whatever the chat model, with its facts. Apps don't
 * choose it; changing it means editing these facts. Its output limit must hold a write call's room, four times the largest
 * record's soft cap: 64,016 tokens. Each call asks it to reason at low effort: at its default effort, a write ran past
 * its 60-second deadline in our tests.
 */
const SUMMARY_MODEL = Object.freeze({ id: 'anthropic/claude-haiku-5.5', contextWindowTokens: 1_000_000, maxOutputTokens: 128_000, reasoning: /** @type {const} */ ('low') });
// Two folds plus one opportunity to retry within the three calls each compaction may make.
const MAX_FOLDS = 2;
const MAX_SUMMARY_CALLS = 3;
/**
 * The original per-call share of the job budget: 60 seconds up to a 12,000-character record, then 5 ms more a character, so the largest
 * record keeps the same time per character (128 seconds at 25,600).
 * @param {number} recordCharacters
 */
const writerTimeoutMs = (recordCharacters) => 60_000 + 5 * Math.max(0, recordCharacters - 12_000);
/**
 * A job's longest time in model calls, after which the default lock's lease lapses: 3 minutes at 12,000 characters.
 * shortcut: the lease leaves no time for the app's summaryCalls; an app whose approvals or reports can be slow passes a
 * lock that holds longer.
 * @param {number} recordCharacters
 */
export const longestCompactionMs = (recordCharacters) => MAX_SUMMARY_CALLS * writerTimeoutMs(recordCharacters);
const encoder = new TextEncoder();
const instructionTokens = tokensForBytes(encoder.encode(CONTINUITY_WRITER_PROMPT).length);

/**
 * Each write tries one growing fold. Size the JSON array one whole exchange at a time, rounding only the full part.
 * @param {VerifiedContinuityRecord | undefined} prior
 * @param {number} softCapCharacters
 * @param {import('../ports/continuity-sizing.d.mts').ContinuitySizing} sizing
 * @param {number} loneFoldTokens The most one exchange alone in its fold may read.
 */
function createFoldFit(prior, softCapCharacters, { writerBudgetCharacters: maxCharacters, firstFoldInputTokens }, loneFoldTokens) {
  const envelope = encoder.encode(JSON.stringify({ kind: 'write', units: [], maxCharacters })).length;
  const priorBytes = prior ? encoder.encode(JSON.stringify(prior)).length : 0;
  const actual = prior ? ',"prior":'.length + priorBytes : 0;
  const padded = ',"prior":""'.length + Math.max(softCapCharacters, priorBytes);
  let bytes = 0;
  /** @param {readonly ContinuityFoldUnit[]} fold @param {readonly ContinuityFoldUnit[]} group */
  return (fold, group) => {
    for (const unit of group) bytes += (bytes ? 1 : 0) + encoder.encode(JSON.stringify(unit)).length;
    // The first exchange may spend unused prior room. Additional groups keep the usual headroom.
    const structured = envelope + bytes + (fold.length ? padded : actual);
    return instructionTokens + tokensForBytes(structured) <= (fold.length ? firstFoldInputTokens : loneFoldTokens);
  };
}

/**
 * Fold planning uses the same estimate for reference text and rendered inputs. Dense text can cost more.
 * Approval below converts the rendered estimate back to a byte bound before the app reserves a call.
 * @type {ContinuityTokenEstimator}
 */
const estimateParts = (parts, modelId) => ({
  estimate: parts.reduce((sum, { text }) => sum + defaultTokenEstimator.estimateInputTokens({ modelId, requiredInput: text, history: [] }), 0),
  quality: 'conservative_bound',
  family: 'utf8-bytes',
  estimatorVersion: defaultTokenEstimator.version,
  marginApplied: 1,
});

/**
 * A history message as one source event: user text authored, assistant text delivered. The snapshot leaves tool
 * messages and non-text parts out of the record.
 * @param {string} conversationId
 * @param {MemoryMessage} message
 * @param {number} index
 * @returns {ContinuityTranscriptRow}
 */
function transcriptRow(conversationId, message, index) {
  const provenance = message.role === 'user' ? 'authored' : 'delivered';
  const { content } = message;
  /** @type {unknown[]} */
  const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  return {
    conversationId, id: String(index + 1), sequence: index + 1, role: message.role, visible: true, authorized: true,
    lineage: { version: 1, state: 'source_event' },
    parts: parts.map((part) => {
      const { type, text } = /** @type {{ type?: unknown; text?: unknown }} */ (part ?? {});
      return type === 'text' && typeof text === 'string' ? { kind: /** @type {const} */ ('text'), text, provenance } : { kind: /** @type {const} */ ('attachment') };
    }),
  };
}

/** A user message and everything that answers it: a record covers the whole exchange or none of it. Exchanges the app
 * allows no record to end between stay together too. Tool results still stay out of the writer.
 * @param {readonly MemoryMessage[]} history @param {number} through @param {readonly number[]} [recordEnds]
 */
function wholeExchanges(history, through, recordEnds) {
  const allowed = recordEnds && new Set(recordEnds);
  /** The end of each message's fold group. @type {Map<number, number>} */
  const ends = new Map();
  let foldThrough = 0;
  for (let end = 1; end <= through; end++) {
    if ((end < history.length && history[end].role !== 'user') || (allowed && !allowed.has(end))) continue;
    while (foldThrough < end) ends.set(++foldThrough, end);
  }
  return {
    /** The last message a record may cover: the messages after it wait for an end the app allows. */
    foldThrough,
    /** @param {ContinuityFoldUnit} first @param {ContinuityFoldUnit} next */
    sameExchange: (first, next) => first.kind === 'source_event' && next.kind === 'source_event'
      && next.source.sequence <= (ends.get(first.source.sequence) ?? 0),
  };
}

/**
 * The usage the AI SDK reports, as the writer counts it: a count that isn't a whole number wasn't reported.
 * @param {{ inputTokens?: unknown; outputTokens?: unknown } | undefined} usage
 * @returns {ContinuityProviderUsage}
 */
function reportedUsage(usage) {
  /** @param {unknown} count */
  const whole = (count) => (Number.isSafeInteger(count) && Number(count) >= 0 ? Number(count) : undefined);
  const inputTokens = whole(usage?.inputTokens), outputTokens = whole(usage?.outputTokens);
  if (inputTokens !== undefined && outputTokens !== undefined) return { status: 'known', usage: { inputTokens, outputTokens } };
  if (inputTokens === undefined && outputTokens === undefined) return { status: 'unknown' };
  return { status: 'partial', usage: { ...(inputTokens !== undefined && { inputTokens }), ...(outputTokens !== undefined && { outputTokens }) } };
}

/**
 * The Gateway tag of an approval answered as `{ tag }`, sent as it is, or undefined for any other answer.
 * @param {unknown} answer
 */
function approvedTag(answer) {
  const tag = typeof answer === 'object' && answer !== null ? /** @type {{ tag?: unknown }} */ (answer).tag : undefined;
  return typeof tag === 'string' && tag !== '' ? tag : undefined;
}

/**
 * The record a summary reply holds: its JSON, read without one Markdown code fence around it (```json or ```), as the
 * summary model sometimes writes. Anything else around the JSON, or text that isn't JSON, gives undefined: an invalid
 * record.
 * @param {string} text
 * @returns {unknown}
 */
export function parseRecordReply(text) {
  const fenced = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/u.exec(text);
  const json = fenced ? fenced[1] : text;
  try {
    return JSON.parse(json);
  } catch {
    try {
      return JSON.parse(withoutStrayClosers(json));
    } catch {
      return undefined;
    }
  }
}

/** @param {string} text */
function withoutStrayClosers(text) {
  /** @type {string[]} */
  const open = [];
  let kept = '';
  let inString = false;
  let escaped = false;
  for (const character of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === '{' || character === '[') open.push(character === '{' ? '}' : ']');
    else if (character === '}' || character === ']') {
      if (open.at(-1) !== character) continue;
      open.pop();
    }
    kept += character;
  }
  return kept;
}

/** @param {Entry} entry */
function entrySequence(entry) {
  return currentCitations(entry).reduce((oldest, citation) => Math.min(oldest, citation.sequence), Infinity);
}

/** Resolve all verified changes before counting a collapse, merging or evicting any evidence.
 * @param {readonly MemoryMessage[]} history @param {number} through
 * @param {VerifiedContinuityRecord} write @param {readonly Entry[]} prior @param {VerifiedContinuityRecord} [first]
 */
function reconcile(history, through, write, prior, first) {
  const { current, changes, protectedEntry } = resolveCorrections([...prior, ...(first?.entries ?? []), ...write.entries], history, through);
  const retained = prior.filter(current);
  const entries = [...write.entries.filter(current), ...changes];
  /** @type {Entry[]} */
  const suggestions = [];
  for (const edit of write.entries) {
    const kept = protectedEntry(edit, retained);
    if (!kept) continue;
    const key = entryKey(kept);
    if (!entries.some(other => entryKey(other) === key)) entries.push(kept);
    // Keep the proposal verifiable if the next writer cites it again. It cannot
    // supersede the user's decision or turn into a standing instruction.
    if ('latest' in edit && edit.latest.citations.every(c => c.speaker === 'agent')) {
      suggestions.push({ category: 'suggestion', claim: edit.latest });
    }
  }
  // Count the retry on its own before restoring verified rules and changes it omitted.
  const merge = entries.length * 2 < retained.length;
  let tainted = write.tainted;
  if (first) {
    const seen = new Set(entries.filter(entry => !('claim' in entry)).map(citationKey));
    for (const entry of first.entries) {
      if ('claim' in entry || !current(entry)) continue;
      const key = citationKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(entry);
      tainted ||= first.tainted;
    }
  }
  return { write: { ...write, entries, tainted }, retained, merge, suggestions };
}

/** @param {Entry} entry */
function citationKey(entry) {
  const citations = 'prior' in entry ? [...entry.prior.citations, ...entry.latest.citations] : currentCitations(entry);
  return JSON.stringify(citations.map(({ sourceId, startByte, endByte }) => JSON.stringify([sourceId, startByte, endByte])).sort());
}

/** An advisory suggestion cannot stand in for a rule citing the same words.
 * @param {Entry} entry */
function entryKey(entry) {
  return entry.category + citationKey(entry);
}

/** UTF-8 bytes of a verified JSON fragment inside the turn message's content string, without its two delimiters.
 * prepareTurn serializes that message when estimating the planner floor, so quotes and backslashes are escaped again.
 * @param {VerifiedContinuityRecord | Entry} value
 */
function recordMessageBytes(value) {
  return encoder.encode(JSON.stringify(JSON.stringify(value))).length - 2;
}

/** Preserve the writer's order. Beyond the byte ceiling, evict the oldest facts before any rules.
 * @param {VerifiedContinuityRecord} record @param {number} ceiling
 */
function trimRecord(record, ceiling) {
  let bytes = recordMessageBytes(record);
  if (bytes <= ceiling) return { record, bytes };
  // An entry that cannot fit by itself must not displace any smaller entries.
  const capacity = ceiling - recordMessageBytes({ ...record, entries: [] });
  const evictionOrder = record.entries.map(entry => ({ entry, size: recordMessageBytes(entry) })).sort((a, b) =>
    Number(b.size > capacity) - Number(a.size > capacity) ||
    Number(a.entry.category === 'standing_instruction') - Number(b.entry.category === 'standing_instruction') ||
    entrySequence(a.entry) - entrySequence(b.entry));
  const removed = new Set();
  for (const { entry, size } of evictionOrder) {
    removed.add(entry);
    bytes -= size + Number(removed.size < record.entries.length);
    if (bytes <= ceiling) break;
  }
  return { record: { ...record, entries: record.entries.filter(entry => !removed.has(entry)) }, bytes };
}

/** Only verified entries reach this step. Copies retain their citation ranges and taint for the next fold.
 * @param {VerifiedContinuityRecord} write @param {readonly Entry[]} prior
 * @param {number} ceiling @param {boolean} merge
 * @param {readonly Entry[]} suggestions
 * @returns {VerifiedContinuityRecord}
 */
function recordToSave(write, prior, ceiling, merge, suggestions) {
  // Even the smallest target needs the bytes of the verified JSON frame.
  ceiling = Math.max(ceiling, recordMessageBytes({ ...write, entries: [] }));
  const oldRules = prior.filter(entry => entry.category === 'standing_instruction')
    .sort((a, b) => entrySequence(a) - entrySequence(b));
  let entries = [...write.entries];
  if (merge) {
    const oldFacts = prior.filter(entry => entry.category !== 'standing_instruction');
    const ruleKeys = new Set([...write.entries.filter(entry => entry.category === 'standing_instruction'), ...oldRules].map(citationKey));
    const seen = new Set();
    entries = [];
    // During recovery the ceiling applies to the whole merge, so rules have eviction priority over facts.
    for (const entry of [...write.entries, ...oldFacts, ...oldRules]) {
      const key = citationKey(entry);
      if (seen.has(key) || (entry.category !== 'standing_instruction' && ruleKeys.has(key))) continue;
      seen.add(key);
      entries.push(entry);
    }
  }
  let { record, bytes } = trimRecord({ ...write, entries }, ceiling);
  // If every new entry is individually too large, keep the still-current evidence that already fitted.
  if (!record.entries.length && prior.length) {
    ({ record, bytes } = trimRecord({ ...write, entries: prior }, ceiling));
  }
  // Proposals use only spare bytes and never displace a rule or fact.
  const carry = merge ? suggestions : [...oldRules, ...correctionsToCarry(prior, record.entries), ...suggestions];
  if (!carry.length) return record;
  entries = [...record.entries];
  const held = new Set(record.entries.map(entryKey));
  for (const entry of carry) {
    const key = entryKey(entry);
    if (held.has(key)) continue;
    const size = recordMessageBytes(entry) + Number(entries.length > 0);
    if (bytes + size > ceiling) continue;
    entries.push(entry);
    held.add(key);
    bytes += size;
  }
  return { ...record, entries };
}

/**
 * Returns on the deadline and aborts the call's signal, even when the app's generate never settles.
 * @type {ContinuityWriterPorts['withinDeadline']}
 */
async function withinDeadline(timeoutMs, run) {
  const controller = new AbortController();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    return await Promise.race([
      run(controller.signal).then((reply) => ({ status: /** @type {const} */ ('returned'), reply })),
      /** @type {Promise<{ status: 'timeout' }>} */ (new Promise((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ status: 'timeout' });
        }, timeoutMs);
      })),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Writes the chat's next record on its last one with the SDK's summary model and saves it, one fold at a time, so a
 * later fold's failure never loses an earlier one. Never throws.
 * @param {{ conversationId: string; history: readonly MemoryMessage[]; historyRevision?: string; tailAfter: number;
 *   recordEnds?: readonly number[]; recordCharacters: number }} job
 *   tailAfter: the last message to fold; the messages after it stay word for word beside the record.
 *   recordEnds: the message counts the app lets a record cover. Without it, every whole exchange.
 * @param {{ store: MemoryRecordStore; generate: MemoryGenerate; lock: MemoryLock; summaryCalls?: MemorySummaryCalls;
 *   onSave?: (dropped: MemoryDroppedEntries | undefined) => void }} ports
 *   onSave: told of each record the job saves, with the entries it dropped, if any.
 * @returns {Promise<CompactResult>}
 */
export async function compactConversation(job, { store, generate, lock, summaryCalls, onSave }) {
  const { conversationId, history, historyRevision, recordCharacters } = job;
  const { foldThrough, sameExchange } = wholeExchanges(history, job.tailAfter, job.recordEnds);
  /** @type {{ calls: number; inputTokens: number | null; outputTokens: number | null }} */
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0 };
  /** The entries the job's saved records dropped, by reason, which every result after a save reports. @type {DroppedReasons} */
  const dropped = {};
  /**
   * @param {Exclude<MemoryCompactionFailure, 'fold_over_budget'>} reason
   * @returns {CompactResult}
   */
  const failed = (reason) => ({ status: 'failed', reason, usage: { ...usage }, ...droppedEntries(dropped) });

  // The writer's reply room includes its reasoning. The saved JSON has a separate UTF-8 byte ceiling.
  const softCapCharacters = Math.floor(recordCharacters * 5 / 4);
  const softCapTokens = Number(estimateParts([{ kind: 'prose', text: 'x'.repeat(softCapCharacters) }], SUMMARY_MODEL.id).estimate);
  const writeRoom = 4 * softCapTokens;
  // Keep at least half of the 64,000-byte fold read for the prompt and new messages at every target.
  const ceiling = Math.min(32_000, Math.floor(softCapCharacters * 1.5));
  const sizer = createContinuitySizer({
    modelId: SUMMARY_MODEL.id, contextWindowTokens: SUMMARY_MODEL.contextWindowTokens, reservedOutputTokens: writeRoom,
    calibrationId: defaultTokenEstimator.version, recordCharacters, conservativeBound: true,
  }, estimateParts);
  if (sizer.status === 'refused') return failed('invalid_limits');

  // An exchange is never split, so one too big for a shared fold goes alone, up to the summary model's window at one token a byte.
  const loneFoldTokens = Math.floor((SUMMARY_MODEL.contextWindowTokens - writeRoom) / BYTES_PER_TOKEN);
  // Direct /records writers retain their condense policy. compact() accepts each checked write at its measured size.
  const writeSizer = { ...sizer, sizing: { ...sizer.sizing, firstFoldInputTokens: loneFoldTokens }, checkRecord(/** @type {readonly ContinuityTokenPart[]} */ parts) {
    const checked = sizer.checkRecord(parts);
    return checked.status === 'over_soft_cap' ? { ...checked, status: /** @type {const} */ ('fits') } : checked;
  } };
  const callShare = writerTimeoutMs(recordCharacters);
  const jobEnds = Date.now() + longestCompactionMs(recordCharacters);
  const timeLeft = () => jobEnds - Date.now();
  const canCallAgain = () => usage.calls < MAX_SUMMARY_CALLS && timeLeft() >= 2 * callShare;

  /** @type {unknown} */
  let leaseId;
  try {
    leaseId = await lock.reserve(conversationId);
  } catch {
    return failed('lock_failed');
  }
  if (leaseId === null) return { status: 'busy' };
  if (typeof leaseId !== 'string') return failed('lock_failed');
  try {
    let saved;
    if (historyRevision && !await isCurrent(store, conversationId, historyRevision)) return { status: 'stale' };
    try {
      saved = await readSavedRecord(await store.get(conversationId), job);
    } catch {
      return failed('store_failed');
    }
    // The store's count, which the next save must still find.
    let expectedCoveredThrough = saved?.coveredThrough ?? 0;
    // The caller could be an old job, or have cut its history since. A different prefix is never permission to replace a record.
    if (history.length < foldThrough || saved?.mismatch || (saved?.record && !matchesPrefix(history, expectedCoveredThrough, saved.prefix))) return { status: 'stale' };
    // A record the SDK can't read isn't built on: the job starts again from the first message and saves over it.
    /** @type {{ record: VerifiedContinuityRecord; coveredThrough: number } | undefined} */
    let previous = saved?.record ? { record: saved.record, coveredThrough: expectedCoveredThrough } : undefined;
    if ((previous?.coveredThrough ?? 0) >= foldThrough) return { status: 'skipped', reason: 'nothing_to_fold' };
    if (!previous && foldThrough <= expectedCoveredThrough) return { status: 'stale' };
    /** @type {string} */
    let input;
    try {
      input = prefixText(history, foldThrough);
    } catch {
      return failed('invalid_request');
    }
    const prepared = prepareContinuitySnapshot({
      conversationId, fromSequence: 1, throughSequence: foldThrough,
      rows: history.slice(0, foldThrough).map((message, index) => transcriptRow(conversationId, message, index)),
    });
    if (prepared.status === 'refused') return failed('invalid_request');

    /** The model ID the last call's result reported, which its report and the record keep. @type {string | null} */
    let reportedModelId = null;
    /** The provider the AI Gateway says served the last call, which its report carries. @type {string | null} */
    let reportedProviderId = null;
    /** Whether the last call was a write whose reply was text that isn't a record's JSON. */
    let malformedWrite = false;
    let dispatched = false;
    let stale = false;
    /** Each approved call by its ID, with the app's Gateway tag or null. @type {Map<string, { call: MemorySummaryCall; tag: string | null }>} */
    const approved = new Map();
    /** @param {object} input @returns {ContinuityTokenPart[]} */
    const render = (input) => [{ kind: 'prose', text: CONTINUITY_WRITER_PROMPT }, { kind: 'structured', text: JSON.stringify(input) }];
    /** @type {Omit<ContinuityWriterPorts, 'renderPlanningInput'>} */
    const ports = {
      // The model reads its size as a ceiling in characters, never the SDK's token target.
      renderInput: ({ kind, units, prior, maxCharacters }) => render({ kind, units, prior, maxCharacters }),
      select: () => ({ outcome: 'selected', primaryModelId: SUMMARY_MODEL.id, providerOptions: {} }),
      // The app may refuse each call, or approve it with a Gateway tag. Without summaryCalls, all are approved.
      async reserve({ kind, maxInputTokens, maxOutputTokens }) {
        /** @type {MemorySummaryCall} */
        const call = Object.freeze({
          callId: globalThis.crypto.randomUUID().replaceAll('-', ''), conversationId, model: SUMMARY_MODEL.id,
          kind: kind === 'condense' ? 'condense' : 'write', maxOutputTokens,
          // Each part was rounded up and framed. Undo the division only here, reserving at least one token per UTF-8 byte.
          maxInputTokens: maxInputTokens * BYTES_PER_TOKEN,
        });
        /** @type {unknown} */
        const answer = summaryCalls ? await summaryCalls.approve(call) : true;
        const tag = answer === true ? null : approvedTag(answer);
        if (tag === undefined) return { status: 'refused' };
        dispatched = false;
        reportedModelId = null;
        reportedProviderId = null;
        approved.set(call.callId, { call, tag });
        return { status: 'admitted', attemptKey: call.callId };
      },
      // The writer dispatches each call under its own ID, an opaque tag that generate never sends.
      claimDispatch: async (callId) => ({ status: 'dispatch', gatewayTag: callId }),
      // Counted before the app's report, so one that throws (settlement_unavailable: nothing unpaid is saved) still
      // shows in usage.
      async report(callId, result) {
        /** @type {{ inputTokens: number | null; outputTokens: number | null }} */
        const used = { inputTokens: null, outputTokens: null };
        for (const key of /** @type {const} */ (['inputTokens', 'outputTokens'])) {
          const count = dispatched ? (result.status === 'unknown' ? undefined : result.usage[key]) : 0;
          used[key] = count ?? null;
          usage[key] = usage[key] === null || count === undefined ? null : Number(usage[key]) + count;
        }
        const { call } = /** @type {{ call: MemorySummaryCall }} */ (approved.get(callId));
        await summaryCalls?.report(call, { ...used, modelId: reportedModelId, providerId: reportedProviderId,
          generationId: result.generationId ?? null });
      },
      // The check answers the summary model: whatever model ID the provider reports, the record keeps it and is never
      // refused for it.
      confirmServedModel: () => ({ modelId: SUMMARY_MODEL.id, providerId: 'app' }),
      async generate({ parts, maxOutputTokens, providerOptions }, abortSignal) {
        if ((historyRevision && !await isCurrent(store, conversationId, historyRevision)) || abortSignal.aborted ||
            !matchesPrefix(history, foldThrough, input)) {
          stale = true;
          return { status: 'failed', usage: { status: 'unknown' } };
        }
        const { call, tag } = /** @type {{ call: MemorySummaryCall; tag: string | null }} */ (approved.get(providerOptions.gateway.tags[0]));
        dispatched = true;
        usage.calls += 1;
        malformedWrite = false;
        const result = await generate({
          model: SUMMARY_MODEL.id, instructions: parts[0].text, prompt: parts[1].text, maxOutputTokens, reasoning: SUMMARY_MODEL.reasoning, abortSignal,
          maxRetries: 0,
          // The app's tag, so its Gateway spend report shows the call.
          ...(tag !== null && { providerOptions: { gateway: { tags: [tag] } } }),
        });
        reportedModelId = typeof result?.response?.modelId === 'string' ? result.response.modelId : null;
        const finalProvider = result?.providerMetadata?.gateway?.routing?.finalProvider;
        reportedProviderId = typeof finalProvider === 'string' && finalProvider !== '' ? finalProvider : null;
        // The Gateway's generation ID, which the call's report carries.
        const generationId = result?.providerMetadata?.gateway?.generationId;
        const reply = { usage: reportedUsage(result?.usage), ...(typeof generationId === 'string' && generationId !== '' && { generationId }) };
        if (result?.finishReason === 'length') return { ...reply, status: 'length' };
        if (result?.finishReason !== 'stop') return { ...reply, status: 'failed' };
        const candidate = parseRecordReply(result.text);
        malformedWrite = candidate === undefined && call.kind === 'write';
        return { ...reply, status: 'complete', candidate };
      },
      withinDeadline: (_timeout, dispatch) => {
        const remaining = timeLeft();
        return remaining <= 0 || (usage.calls > 0 && remaining < 2 * callShare)
          ? Promise.resolve({ status: 'timeout' }) : withinDeadline(remaining, dispatch);
      },
    };

    let folds = 0;
    /** @param {VerifiedContinuityRecord} [first] A settled, verified reply to this same fold. */
    const writeFold = async (first) => {
      const reply = await writePlannedRecord({
        snapshot: prepared.snapshot, ...(previous && { previous }), configuredModelId: SUMMARY_MODEL.id,
        models: [{ sizer: writeSizer, contextWindowTokens: SUMMARY_MODEL.contextWindowTokens, maxOutputTokens: SUMMARY_MODEL.maxOutputTokens }],
        maxFolds: 1, maxAttempts: 1, writeOutputTokens: writeRoom, condenseOutputTokens: softCapTokens,
        lengthRetry: false, timeoutMs: Math.max(1, timeLeft()),
      }, ports, createFoldFit(previous?.record, softCapCharacters, sizer.sizing, loneFoldTokens), sameExchange);
      if (reply.status === 'failed') return reply;
      return { ...reply, current: reconcile(history, reply.coveredThrough, reply.record, previous?.record.entries ?? [], first) };
    };

    while (folds < MAX_FOLDS && (previous?.coveredThrough ?? 0) < foldThrough && (usage.calls === 0 || canCallAgain())) {
      let written = await writeFold();
      const malformed = written.status === 'failed' && written.reason === 'invalid_record' && malformedWrite;
      const collapse = written.status === 'written' && written.current.merge;
      if ((malformed || collapse) && canCallAgain()) {
        /** @type {string | null} */
        const firstModel = reportedModelId;
        const retry = await writeFold(written.status === 'written' ? written.record : undefined);
        // A settled, verified first write can still be merged when its retry supplies no usable record.
        if (retry.status === 'written' || written.status === 'failed') written = retry;
        else reportedModelId = firstModel;
      }
      if (stale) return { status: 'stale', ...droppedEntries(dropped) };
      if (written.status === 'failed') {
        if (folds > 0 || written.reason === 'nothing_to_fold') break;
        if (written.reason === 'fold_over_budget') {
          return { status: 'failed', reason: written.reason, maxInputTokens: written.maxInputTokens, usage: { ...usage }, ...droppedEntries(dropped) };
        }
        return failed(written.reason);
      }
      const { write, retained, merge, suggestions } = written.current;
      const record = recordToSave(write, retained, ceiling, merge, suggestions);
      // Keeping the old record would reactivate any entry that this fold superseded.
      if (!record.entries.length && retained.length && retained.length === previous?.record.entries.length) {
        if (folds > 0) break;
        return { status: 'skipped', reason: 'record_would_be_empty', usage };
      }
      /** @type {unknown} */
      let answer;
      try {
        // Within a revision the count is a compare-and-swap token. Never reuse or rewind it on legacy recovery.
        if (written.coveredThrough <= expectedCoveredThrough || !matchesPrefix(history, foldThrough, input)) return { status: 'stale', ...droppedEntries(dropped) };
        const text = await savedRecordText(record, reportedModelId, job, written.coveredThrough);
        if (!matchesPrefix(history, foldThrough, input)) return { status: 'stale', ...droppedEntries(dropped) };
        answer = await store.save({
          conversationId, expectedCoveredThrough, coveredThrough: written.coveredThrough, record: text,
          ...(historyRevision && { expectedHistoryRevision: historyRevision }),
        });
      } catch {
        if (folds > 0) break;
        return failed('store_failed');
      }
      if (answer === false) return { status: 'stale', ...droppedEntries(dropped) };
      if (answer !== true) {
        if (folds > 0) break;
        return failed('store_failed');
      }
      expectedCoveredThrough = written.coveredThrough;
      previous = { record, coveredThrough: written.coveredThrough };
      folds += 1;
      for (const [reason, count] of Object.entries(written.dropped?.reasons ?? {})) {
        const key = /** @type {ContinuityRecordRejection} */ (reason);
        dropped[key] = (dropped[key] ?? 0) + Number(count);
      }
      onSave?.(written.dropped);
    }
    return folds > 0
      ? { status: 'saved', coveredThrough: expectedCoveredThrough, usage, ...droppedEntries(dropped) }
      : { status: 'skipped', reason: 'nothing_to_fold' };
  } finally {
    try {
      await lock.release(leaseId);
    } catch {
      // The lease lapses.
    }
  }
}

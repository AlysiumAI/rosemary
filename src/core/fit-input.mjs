import { defaultTokenEstimator, tokensForBytes } from './default-token-estimator.mjs';
import { measureInput } from './input-policy.mjs';
import { SEARCH_TOOL_DEFINITION } from './search-tool.mjs';
import { prefixText, matchesPrefix } from './memory-record.mjs';

/** @typedef {Exclude<ReturnType<typeof import('./input-policy.mjs').resolveInputPolicy>, string>} Policy */
/** @typedef {import('../ports/memory.d.mts').MemoryMessage} Message */
/** @typedef {import('../ports/memory.d.mts').MemoryRecordMessage} RecordMessage */
/** @typedef {import('../ports/memory.d.mts').MemoryInputPlan} InputPlan */
/** @typedef {NonNullable<Awaited<ReturnType<typeof import('./search-tool.mjs').searchBeforeAnswer>>>} Evidence */
/** @typedef {{ through: number, message: RecordMessage, maxQuotes: number,
 *   quote: (through: number, room: number) => { record: RecordMessage, addedTokens: number } }} RecordSource */

/**
 * @template {Message} M
 * @param {{ policy: Policy, turn: import('../ports/memory.d.mts').PrepareTurnRequest<M>, maxOutputTokens: number,
 *   requiredInput: string, groups: import('../ports/contracts.d.mts').SourceHistoryGroup[], start: number, schedule?: { tail: number, threshold: number },
 *   first: number, search: boolean, historyIsCurrent: () => Promise<boolean>, source?: RecordSource,
 *   retrieve?: (shown: readonly Message[], withRecord: boolean) => Promise<Evidence | null> }} settings
 */
export async function fitInput({ policy, turn, maxOutputTokens, requiredInput, groups, start, first, search, schedule, historyIsCurrent, source, retrieve }) {
  const { route, countInput, limits } = policy;
  const { instructions, history, message } = turn;
  const searchTool = search ? SEARCH_TOOL_DEFINITION : undefined;
  const toolTokens = searchTool ? tokensForBytes(new TextEncoder().encode(searchTool).length) : 0;
  const omitted = { checkpoint: false, originalWording: false, retrievedEvidence: false };
  const from = /** @param {number} index */ index => index === groups.length ? start : groups[index].events[0].sequence - 1;
  /** @type {InputPlan | undefined} */
  let failedCount;
  // Count the checkpoint without optional quotes and every exchange after it. Reuse the fitting pass
  // when it already measured this candidate, even if it was too large to send.
  let uncovered = 0;
  while (source && uncovered < groups.length && groups[uncovered].sequence <= source.through) uncovered++;
  /** @type {number | undefined} */
  let conversationTokens;
  /** @type {number | undefined} */
  let floorTokens;

  /** @param {number} index @param {RecordMessage} [record] @param {Evidence} [evidence] */
  async function measure(index, record, evidence) {
    const messages = [...(record ? [record] : []), ...history.slice(from(index)), ...(evidence ? [evidence.message] : []), message];
    const extra = [record, evidence?.message].reduce((sum, m) =>
      sum + (m ? tokensForBytes(new TextEncoder().encode(JSON.stringify(m)).length) : 0), 0);
    const estimatedInputTokens = toolTokens + extra + defaultTokenEstimator.estimateInputTokens({
      modelId: route.modelId, requiredInput, history: groups.slice(index),
    });
    if (!await historyIsCurrent()) throw new Error();
    const snapshot = prefixText(messages, messages.length);
    const measured = await measureInput(countInput, { route, instructions, messages, searchTool, maxOutputTokens });
    if (!await historyIsCurrent() || !matchesPrefix(messages, messages.length, snapshot)) throw new Error();
    const inputPlan = { ...limits, ...measured, estimatedInputTokens, omitted: { ...omitted, historyMessages: from(index) } };
    if (measured.verifiedInputTokens === null) {
      failedCount = inputPlan;
      throw new Error();
    }
    if (schedule && !evidence && (!record || record === source?.message)) {
      const begin = record ? uncovered : 0;
      if (index === begin) conversationTokens = measured.verifiedInputTokens;
      if (index === Math.max(begin, schedule.tail)) floorTokens = measured.verifiedInputTokens;
    }
    return { fits: measured.verifiedInputTokens <= limits.maxInputTokens, messages, inputPlan, index, record, evidence, snapshot };
  }

  // A checkpoint never hides a gap in the more recent exchanges. Fall back to raw history when it won't fit.
  /** @param {RecordSource} saved */
  async function withRecord(saved) {
    const index = Math.max(first, uncovered);
    const through = Math.min(saved.through, from(index));
    const full = saved.quote(through, saved.maxQuotes);
    let best = await measure(index, full.record);
    if (best.fits) return best;
    if (!full.addedTokens) return null;
    omitted.originalWording = true;
    best = await measure(index, saved.message);
    if (!best.fits) return null;
    // userHistory only quotes a contiguous newest suffix. Vary its byte allowance, recounting changed renders.
    let low = 0, high = full.addedTokens;
    while (high - low > 1) {
      const mid = Math.floor((high + low) / 2);
      const smaller = saved.quote(through, mid);
      if (smaller.record.content === best.record?.content) { low = mid; continue; }
      const trial = await measure(index, smaller.record);
      if (trial.fits) { low = mid; best = trial; }
      else high = smaller.addedTokens;
    }
    // If even the latest covered wording was displaced, prefer the raw correction over an older note.
    return best.record === saved.message && through === start ? null : best;
  }

  async function recent() {
    let lower = first, upper = groups.length;
    let best = await measure(lower);
    if (best.fits || lower === upper) return best;
    best = await measure(upper);
    if (!best.fits) return best;
    // Seek the longest verified suffix without a counter invocation per exchange.
    while (upper - lower > 1) {
      const mid = Math.floor((lower + upper) / 2);
      const trial = await measure(mid);
      if (trial.fits) { upper = mid; best = trial; }
      else lower = mid;
    }
    return best;
  }

  try {
    let best = source ? await withRecord(source) : null;
    if (!best) {
      // A rejected checkpoint cannot determine the window for a raw-history fallback.
      conversationTokens = floorTokens = undefined;
      omitted.checkpoint = !!source;
      best = await recent();
    }
    if (!best.fits) return { reason: /** @type {const} */ ('required_input_overflow'), inputPlan: best.inputPlan };
    if (schedule) {
      // Count only the two structural candidates. A quote or retrieved passage must never trigger another write.
      const begin = best.record ? uncovered : 0;
      const base = best.record ? source?.message : undefined;
      if (conversationTokens === undefined) await measure(begin, base);
      // The retained floor can only raise the threshold. No extra count below the first target.
      if (conversationTokens !== undefined && conversationTokens >= schedule.threshold && floorTokens === undefined)
        await measure(Math.max(begin, schedule.tail), base);
    }
    if (retrieve && from(best.index) > 0) {
      const evidence = await retrieve(best.messages, !!best.record);
      if (!await historyIsCurrent()) throw new Error();
      if (evidence) {
        const trial = await measure(best.index, best.record, evidence);
        if (trial.fits) return { ...trial, conversationTokens, floorTokens };
        best.inputPlan.omitted.retrievedEvidence = true;
      }
    }
    if (!matchesPrefix(best.messages, best.messages.length, best.snapshot)) throw new Error();
    return { ...best, conversationTokens, floorTokens };
  } catch {
    if (failedCount) return { reason: /** @type {const} */ ('input_count_unavailable'), inputPlan: failedCount };
    return { reason: /** @type {const} */ ('invalid_turn') };
  }
}

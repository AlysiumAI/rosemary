/** @typedef {import('../ports/contracts.d.mts').Checkpoint} Checkpoint */
/** @typedef {import('../ports/contracts.d.mts').CheckpointLoadResult} CheckpointLoadResult */
/** @typedef {import('../ports/contracts.d.mts').CompactionWindowReport} CompactionWindowReport */
/** @typedef {import('../ports/contracts.d.mts').FallbackReason} FallbackReason */
/** @typedef {{ tokens: number, setBy: CompactionWindowReport['setBy'] }} CompactionThreshold */

/** @param {number} tokens */
function validTokenCount(tokens) {
  return Number.isSafeInteger(tokens) && tokens >= 0;
}

/**
 * Where the newest whole groups within recentMessageLimit messages start; at 0 without a limit.
 * @param {readonly import('../ports/contracts.d.mts').MemoryHistoryGroup[]} groups
 * @param {number | undefined} recentMessageLimit
 */
function policyStart(groups, recentMessageLimit) {
  let start = groups.length, messages = 0;
  while (start > 0) {
    const group = groups[start - 1];
    const count = 'events' in group ? group.events.length : 2;
    if (recentMessageLimit !== undefined && messages + count > recentMessageLimit) break;
    messages += count; start--;
  }
  return start;
}

/**
 * When compaction may be due, lowest first; a target or percentage at or above the hard limit is the hard limit itself.
 * The front door's tail budget is a third of the first.
 * @param {number} hardLimit
 * @param {number | undefined} compactionWindow
 * @param {number} [compactionPercentOfLimit]
 * @returns {CompactionThreshold[]}
 */
export function compactionThresholds(hardLimit, compactionWindow, compactionPercentOfLimit = 80) {
  return /** @type {CompactionThreshold[]} */ ([
    ...(compactionWindow === undefined ? [] : [{ tokens: compactionWindow, setBy: 'target' }]),
    { tokens: Math.floor(hardLimit * compactionPercentOfLimit / 100), setBy: 'percent' },
  ]).filter(({ tokens }) => tokens < hardLimit).concat({ tokens: hardLimit, setBy: 'hard_limit' }).sort((a, b) => a.tokens - b.tokens);
}

/**
 * The stored tail sets the minimum useful threshold. Measure progress on the whole conversation, before fitting.
 * @param {number} hardLimit
 * @param {CompactionWindowReport['hardLimitSetBy']} hardLimitSetBy
 * @param {number | undefined} compactionWindow
 * @param {number} compactionPercentOfLimit
 * @param {number} floor
 * @param {number} tokens
 * @returns {CompactionWindowReport}
 */
export function describeWindow(hardLimit, hardLimitSetBy, compactionWindow, compactionPercentOfLimit, floor, tokens) {
  const thresholds = compactionThresholds(hardLimit, compactionWindow, compactionPercentOfLimit);
  const threshold = thresholds.find(({ tokens }) => !validTokenCount(floor) || tokens > floor) ?? thresholds[thresholds.length - 1];
  // An unpriceable conversation leaves the plan as it is and reports the measure unavailable.
  const estimatedConversationTokens = validTokenCount(tokens) ? tokens : null;
  return {
    target: compactionWindow ?? null, percentOfLimit: compactionPercentOfLimit, hardLimitTokens: hardLimit, hardLimitSetBy,
    thresholdTokens: threshold.tokens, setBy: threshold.setBy,
    raisedFrom: threshold.tokens > thresholds[0].tokens ? /** @type {'target' | 'percent'} */ (thresholds[0].setBy) : null,
    estimatedConversationTokens, due: estimatedConversationTokens === null ? null : estimatedConversationTokens >= threshold.tokens,
  };
}

/**
 * Where the tail kept word for word beside each record starts: the newest whole groups within recentMessageLimit
 * messages or, without that limit, within verbatimTailTokens, each group measured on its own. No tail without either.
 * The front door's compact() folds every message before it, and the raise floor counts it.
 * @template {import('../ports/contracts.d.mts').MemoryHistoryGroup} Group
 * @param {readonly Group[]} groups
 * @param {{ recentMessageLimit?: number; verbatimTailTokens?: number }} tail
 * @param {(group: Group) => number} groupTokens
 */
export function verbatimTailStart(groups, { recentMessageLimit, verbatimTailTokens }, groupTokens) {
  if (recentMessageLimit !== undefined) return policyStart(groups, recentMessageLimit);
  let start = groups.length, tokens = 0;
  while (start > 0 && verbatimTailTokens !== undefined && (tokens += groupTokens(groups[start - 1])) <= verbatimTailTokens) start--;
  return start;
}

/**
 * @template {import('../ports/contracts.d.mts').MemoryHistoryGroup} Group
 * @param {import('../ports/contracts.d.mts').MemoryTurn<Group>} turn
 * @param {import('../ports/contracts.d.mts').MemoryTurnPorts<Group>} ports
 * @returns {Promise<import('../ports/contracts.d.mts').MemoryTurnPlan<Group>>}
 */
export async function planMemoryTurn(turn, { estimator, checkpoints }) {
  const estimatorVersion = estimator.version;
  const { maxInputTokens, modelId, requiredInput, history, recentMessageLimit } = turn;
  const { compactionWindow, compactionPercentOfLimit = 80, modelMaxInputTokens, verbatimTailTokens } = turn;

  /**
   * @param {readonly Group[]} selected
   * @param {Checkpoint} [checkpoint]
   */
  const estimate = (selected, checkpoint) =>
    estimator.estimateInputTokens({ modelId, requiredInput, history: selected, checkpoint });

  if (recentMessageLimit !== undefined && !validTokenCount(recentMessageLimit)) {
    return { status: 'refused', reason: 'invalid_recent_message_limit', estimatorVersion };
  }

  /** @type {import('../ports/contracts.d.mts').MemoryTurnPlan<Group>} */
  const unavailable = { status: 'refused', reason: 'budget_unavailable', estimatorVersion };
  if (!validTokenCount(maxInputTokens) || modelMaxInputTokens !== undefined && !validTokenCount(modelMaxInputTokens)) return unavailable;
  // Nothing the plan sends crosses the model's limit or the host's budget, whichever is smaller; the report names which.
  const hardLimit = Math.min(maxInputTokens, modelMaxInputTokens ?? maxInputTokens);
  const hardLimitSetBy = modelMaxInputTokens !== undefined && modelMaxInputTokens <= maxInputTokens ? 'model_limit' : 'host_budget';

  if (compactionWindow !== undefined && !(Number.isSafeInteger(compactionWindow) && compactionWindow > 0)
    || !(Number.isInteger(compactionPercentOfLimit) && compactionPercentOfLimit >= 1 && compactionPercentOfLimit <= 100)
    || verbatimTailTokens !== undefined && !validTokenCount(verbatimTailTokens)) {
    return { status: 'refused', reason: 'invalid_compaction_window', estimatorVersion };
  }

  /**
   * Measures the whole conversation since the checkpoint the plan uses, whatever the recent cap sends.
   * @param {readonly Group[]} uncovered
   * @param {Checkpoint} [checkpoint]
   * @returns {{ compactionWindow?: CompactionWindowReport }}
   */
  function windowReport(uncovered, checkpoint) {
    if (turn.mode !== 'compaction') return {};
    // A threshold that the record and the recent messages kept beside it already reach would be due every turn, so it is raised.
    const base = estimate([]);
    const tail = history.slice(verbatimTailStart(history, { recentMessageLimit, verbatimTailTokens }, (group) => estimate([group]) - base));
    const floor = estimate(tail, checkpoint);
    return { compactionWindow: describeWindow(hardLimit, hardLimitSetBy, compactionWindow, compactionPercentOfLimit,
      floor, estimate(uncovered, checkpoint)) };
  }

  if (history.some((group) => 'events' in group)) {
    const ids = new Set();
    let groupSequence = -1, eventSequence = -1;
    for (const group of history) {
      if (!('events' in group) || !validTokenCount(group.sequence) || group.sequence <= groupSequence
        || !Array.isArray(group.events) || group.events.length === 0) return { status: 'refused', reason: 'invalid_source_history', estimatorVersion };
      groupSequence = group.sequence;
      for (const event of group.events) {
        if (!event || typeof event.id !== 'string' || !event.id || ids.has(event.id)
          || !validTokenCount(event.sequence) || event.sequence <= eventSequence
          || !['user', 'assistant'].includes(event.role) || typeof event.content !== 'string'
          || event.sessionId !== undefined && typeof event.sessionId !== 'string'
          || event.date !== undefined && typeof event.date !== 'string') return { status: 'refused', reason: 'invalid_source_history', estimatorVersion };
        ids.add(event.id); eventSequence = event.sequence;
      }
    }
  }
  let estimatedInputTokens = estimate([]);
  if (!validTokenCount(estimatedInputTokens)) return unavailable;
  if (estimatedInputTokens > hardLimit) {
    return { status: 'refused', reason: 'required_input_overflow', estimatorVersion };
  }

  /** @type {FallbackReason | undefined} */
  let fallbackReason;
  if (turn.mode === 'compaction') {
    const { conversationId, checkpointId } = turn;
    /** @type {CheckpointLoadResult} */
    let loaded = { status: 'missing' };
    if (checkpointId !== undefined) {
      try {
        loaded = await checkpoints.load(conversationId, checkpointId);
      } catch {
        loaded = { status: 'unavailable' };
      }
    }

    if (loaded.status !== 'ready') {
      fallbackReason = `checkpoint_${loaded.status}`;
    } else if (
      loaded.checkpoint.id !== checkpointId ||
      !validTokenCount(loaded.checkpoint.coveredThrough) ||
      loaded.checkpoint.coveredThrough === 0 ||
      typeof loaded.checkpoint.record !== 'string' ||
      !loaded.checkpoint.record.trim()
    ) {
      fallbackReason = 'checkpoint_stale';
    } else {
      const { checkpoint } = loaded;
      const uncovered = history.filter((entry) => entry.sequence > checkpoint.coveredThrough);
      const omitted = policyStart(uncovered, recentMessageLimit);
      const tail = uncovered.slice(omitted);
      const tokens = estimate(tail, checkpoint);
      if (validTokenCount(tokens) && tokens <= hardLimit) {
        return {
          status: 'ready',
          mode: 'compaction',
          estimatorVersion,
          estimatedInputTokens: tokens,
          requiredInput,
          checkpoint,
          history: tail,
          selection: {
            state: omitted === 0 ? 'intact' : 'policy_limited',
            included: tail.length,
            omitted,
          },
          ...windowReport(uncovered, checkpoint),
        };
      }
      fallbackReason = validTokenCount(tokens) ? 'checkpoint_over_budget' : 'checkpoint_unavailable';
    }
  }

  const policyBeginning = policyStart(history, recentMessageLimit);
  let start = history.length;
  while (start > policyBeginning) {
    const tokens = estimate(history.slice(start - 1));
    if (!validTokenCount(tokens)) return unavailable;
    if (tokens > hardLimit) break;
    estimatedInputTokens = tokens;
    start -= 1;
  }

  return {
    status: 'ready',
    ...(fallbackReason ? { mode: 'fallback', fallbackReason } : { mode: 'recent' }),
    estimatorVersion,
    estimatedInputTokens,
    requiredInput,
    history: history.slice(start),
    selection: {
      state: start === 0 ? 'intact' : start > policyBeginning ? 'budget_limited' : 'policy_limited',
      included: history.length - start,
      omitted: start,
    },
    ...windowReport(history),
  };
}

import { planMemoryBudget } from './plan-memory-budget.mjs';

/** @typedef {import('../ports/history-selection.d.mts').MemoryHistoryState} MemoryHistoryState */
const DEFAULT_SCAN_ROWS = 5_000;
const REPLAY_ROLES = new Set(['user', 'assistant', 'system']);

/** @param {number | undefined} value @returns {value is number} */
function isCount(value) {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

/** @param {number | undefined} value @returns {value is number} */
function isPositiveCount(value) {
  return isCount(value) && value > 0;
}

/**
 * @template Content
 * @param {readonly import('../ports/history-selection.d.mts').MemoryHistoryRow<Content>[]} rows
 * @param {import('../ports/history-selection.d.mts').MemoryHistoryPageRequest} request
 * @param {number | null} next
 * @param {Set<string>} seen
 * @param {string} currentId
 */
function validPage(rows, { anchor, beforeSequence, limit }, next, seen, currentId) {
  if (rows.length > limit) return false;
  if (beforeSequence === null && anchor.admittedMessageId !== undefined) {
    const first = rows[0];
    if (
      first?.id !== anchor.admittedMessageId ||
      first.role !== 'user' ||
      first.sequence !== anchor.throughSequence
    )
      return false;
  }
  let previous = beforeSequence;
  for (const row of rows) {
    if (
      !row.id ||
      seen.has(row.id) ||
      (!REPLAY_ROLES.has(row.role) && row.role !== 'tool_activity') ||
      !isCount(row.sequence) ||
      row.sequence > anchor.throughSequence ||
      (previous !== null && row.sequence >= previous) ||
      (row.id === currentId && row.id !== anchor.admittedMessageId)
    )
      return false;
    seen.add(row.id);
    previous = row.sequence;
  }
  return next === null || (rows.length > 0 && next > 0 && next === previous);
}

/**
 * @template Content
 * @param {readonly import('../ports/history-selection.d.mts').MemoryHistoryMessage<Content>[]} rows
 * @param {boolean} oldestBlockComplete
 * @param {number} blockSize
 * @param {number} maxInputTokens
 * @param {number} requiredInputTokens
 * @param {number} recentMessageLimit
 * @param {(rows: readonly import('../ports/history-selection.d.mts').MemoryHistoryMessage<Content>[]) => number | null} estimate
 */
function boundedWindow(
  rows,
  oldestBlockComplete,
  blockSize,
  maxInputTokens,
  requiredInputTokens,
  recentMessageLimit,
  estimate
) {
  // With an incomplete scan, ownership of an older block opening is still unproven.
  const minimumBlock = oldestBlockComplete ? 0 : Math.ceil(rows[0].sequence / blockSize);
  const eligible = rows.filter((row) => row.role !== 'system');

  const starts = [];
  let previousBlock = -1;
  for (let index = 0; index < eligible.length - 1; index += 1) {
    const row = eligible[index];
    const block = Math.floor(row.sequence / blockSize);
    if (row.role === 'user' && block >= minimumBlock && block !== previousBlock) {
      starts.push(index);
      previousBlock = block;
    }
  }

  let selected = eligible.slice(-1);
  let inputTokens = requiredInputTokens;
  let low = 0;
  let high = starts.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = eligible.slice(starts[middle]);
    if (candidate.length - 1 > recentMessageLimit) {
      low = middle + 1;
      continue;
    }
    const tokens = estimate(candidate);
    if (tokens === null) return null;
    if (tokens > maxInputTokens) {
      low = middle + 1;
    } else {
      selected = candidate;
      inputTokens = tokens;
      high = middle - 1;
    }
  }
  return { rows: selected, inputTokens };
}

/**
 * @template Content, Reference
 * @param {readonly import('../ports/history-selection.d.mts').MemoryHistoryMessage<Content>[]} rows
 * @param {readonly import('../ports/history-selection.d.mts').MemoryHistoryAttachment<Reference>[]} attachments
 * @param {number} cap
 * @param {readonly string[]} requiredCurrentIds
 */
function validAttachments(rows, attachments, cap, requiredCurrentIds) {
  let remaining = cap;
  const currentIds = new Set();
  for (const attachment of attachments) {
    const { messageIndex, messageId, sizeBytes, id } = attachment;
    if (
      !id ||
      !messageId ||
      !isCount(messageIndex) ||
      rows[messageIndex]?.id !== messageId ||
      !isCount(sizeBytes) ||
      sizeBytes > remaining
    )
      return false;
    remaining -= sizeBytes;
    if (messageIndex === rows.length - 1) currentIds.add(id);
  }
  return requiredCurrentIds.every((id) => currentIds.has(id));
}

/**
 * @template Content
 * @typedef {(Omit<Extract<import('../ports/history-selection.d.mts').MemoryHistorySelection<Content, never, never>, { status: 'selected' }>, 'messages' | 'attachments'> & { omittedWithinRead: number }) | Exclude<import('../ports/history-selection.d.mts').MemoryHistorySelection<Content, never, never>, { status: 'selected' }>} PlannedHistory
 */

/**
 * @template Content
 * @param {readonly import('../ports/history-selection.d.mts').MemoryHistoryMessage<Content>[]} rows
 */
function legalRows(rows) {
  const replay = rows.filter((row) => row.role !== 'system');
  return replay.slice(replay.findIndex((row) => row.role === 'user'));
}

/**
 * @template Required, Content
 * @param {import('../ports/history-selection.d.mts').MemoryHistoryRequest<Required, Content>} request
 * @param {Pick<import('../ports/history-selection.d.mts').MemoryHistoryPorts<Required, Content, never, never>, 'readPage' | 'estimator'>} ports
 * @param {{ coveredThrough?: number; legalWindow?: 'always' | 'bounded' }} [options]
 * @returns {Promise<PlannedHistory<Content>>}
 */
export async function planMemoryHistory(request, { readPage, estimator }, options = {}) {
  const { anchor, current, required, limits, recentMessageLimit } = request;
  const { coveredThrough, legalWindow } = options;
  const { version: estimatorVersion } = estimator;
  const unavailable = /** @type {const} */ ({
    status: 'unavailable',
    state: 'unavailable',
    certainty: 'unavailable',
    included: 0,
    omitted: null,
    estimatorVersion,
  });
  const overflow = /** @type {const} */ ({
    status: 'refused',
    reason: 'required_input_overflow',
    certainty: 'estimated',
    estimatorVersion,
  });
  const {
    pageSize,
    routeReachRows,
    compatibilityRows,
    compatibilityBytes,
    blockSize,
    attachmentBytes,
    scanRows = DEFAULT_SCAN_ROWS,
  } = limits;

  if (recentMessageLimit !== undefined && !isCount(recentMessageLimit)) {
    return {
      status: 'refused',
      reason: 'invalid_recent_message_limit',
      certainty: 'unavailable',
      estimatorVersion,
    };
  }

  const anchorMatches =
    anchor.admittedMessageId === undefined
      ? current.sequence > anchor.throughSequence
      : current.id === anchor.admittedMessageId && current.sequence === anchor.throughSequence;
  if (
    !anchor.conversationId ||
    !current.id ||
    current.role !== 'user' ||
    !isCount(anchor.throughSequence) ||
    !isCount(current.sequence) ||
    !anchorMatches ||
    !isPositiveCount(pageSize) ||
    !isPositiveCount(scanRows) ||
    !isPositiveCount(blockSize) ||
    !isCount(attachmentBytes) ||
    (routeReachRows !== undefined && !isPositiveCount(routeReachRows)) ||
    (compatibilityRows !== undefined && !isPositiveCount(compatibilityRows)) ||
    (compatibilityBytes !== undefined && !isCount(compatibilityBytes))
  )
    return unavailable;

  let remainingCompatibilityBytes = compatibilityBytes;
  if (compatibilityBytes !== undefined) {
    if (!isCount(current.serializedBytes)) return unavailable;
    if (current.serializedBytes > compatibilityBytes) return overflow;
    remainingCompatibilityBytes = compatibilityBytes - current.serializedBytes;
  }

  let budget;
  try {
    budget = planMemoryBudget(
      {
        ...request.budget,
        requiredInput: { required, messages: [current] },
      },
      estimator
    );
  } catch {
    return unavailable;
  }
  if (budget.status === 'refused') return budget;

  /** @param {readonly import('../ports/history-selection.d.mts').MemoryHistoryMessage<Content>[]} messages */
  function estimate(messages) {
    try {
      const { estimate: tokens, estimatorVersion: version } = estimator.estimateInput(
        { required, messages },
        budgetBasis
      );
      return version === estimatorVersion && tokens !== null && isCount(tokens) ? tokens : null;
    } catch {
      return null;
    }
  }

  const { maxInputTokens, requiredInputTokens, basis: budgetBasis } = budget;
  const maximumRows = Math.min(scanRows, routeReachRows ?? Infinity, compatibilityRows ?? Infinity);
  /** @type {number | null} */
  let beforeSequence = null;
  let rawRowsRead = 0;
  let eligibleRowsRead = 0;
  let compatibilityCut = false;
  let exhausted = false;
  /** @type {Exclude<MemoryHistoryState, 'unavailable'>} */
  let state = 'intact';
  const seen = new Set();
  /** @type {import('../ports/history-selection.d.mts').MemoryHistoryMessage<Content>[]} */
  const newest = [];
  /** @type {readonly import('../ports/history-selection.d.mts').MemoryHistoryMessage<Content>[]} */
  let selected = [current];
  let inputTokens = requiredInputTokens;

  while (rawRowsRead < maximumRows) {
    const pageRequest = {
      anchor,
      beforeSequence,
      limit: Math.min(pageSize, maximumRows - rawRowsRead),
    };
    let page;
    try {
      page = await readPage(pageRequest);
    } catch {
      return unavailable;
    }
    if (
      page.status !== 'ready' ||
      !validPage(page.rows, pageRequest, page.nextBeforeSequence, seen, current.id)
    )
      return unavailable;

    rawRowsRead += page.rows.length;
    exhausted = page.nextBeforeSequence === null;
    for (const row of page.rows) {
      if (row.id === current.id) continue;
      if (coveredThrough !== undefined && row.sequence <= coveredThrough) {
        exhausted = true;
        continue;
      }
      if (row.role !== 'tool_activity') eligibleRowsRead += 1;
      if (compatibilityCut) continue;
      if (remainingCompatibilityBytes !== undefined) {
        if (!isCount(row.serializedBytes)) return unavailable;
        if (row.serializedBytes > remainingCompatibilityBytes) {
          compatibilityCut = true;
          continue;
        }
        remainingCompatibilityBytes -= row.serializedBytes;
      }
      if (row.role !== 'tool_activity') newest.push(row);
    }

    selected = [...newest].reverse().concat(current);
    if (legalWindow === 'always') selected = legalRows(selected);
    const tokens = selected.length === 1 ? requiredInputTokens : estimate(selected);
    if (tokens === null) return unavailable;
    inputTokens = tokens;
    if (inputTokens > maxInputTokens) {
      state = 'budget_limited';
      break;
    }
    if (compatibilityCut) {
      state = 'scan_limited';
      break;
    }
    if (exhausted) break;
    if (rawRowsRead === maximumRows) {
      state = routeReachRows === maximumRows ? 'policy_limited' : 'scan_limited';
      break;
    }
    beforeSequence = page.nextBeforeSequence;
  }

  if (recentMessageLimit !== undefined || state === 'budget_limited' || state === 'scan_limited') {
    const bounded = boundedWindow(
      selected,
      exhausted && !compatibilityCut,
      blockSize,
      maxInputTokens,
      requiredInputTokens,
      recentMessageLimit ?? Infinity,
      estimate
    );
    if (!bounded) return unavailable;
    if (state === 'intact' && bounded.rows.length < selected.length) state = 'policy_limited';
    selected = bounded.rows;
    inputTokens = bounded.inputTokens;
  }

  if (state === 'policy_limited' && legalWindow === 'bounded') {
    selected = legalRows(selected);
    const tokens = estimate(selected);
    if (tokens === null) return unavailable;
    if (tokens > maxInputTokens) return overflow;
    inputTokens = tokens;
  }

  const included = selected.length - 1;
  return {
    status: 'selected',
    state,
    certainty: 'estimated',
    included,
    omitted: exhausted ? eligibleRowsRead - included : null,
    omittedWithinRead: eligibleRowsRead - included,
    estimatedInputTokens: inputTokens,
    estimatorVersion,
    budget,
    rows: selected,
  };
}

/**
 * @template Required, Content, Message, Reference
 * @param {import('../ports/history-selection.d.mts').MemoryHistoryRequest<Required, Content>} request
 * @param {import('../ports/history-selection.d.mts').MemoryHistoryPorts<Required, Content, Message, Reference>['materialize']} materialize
 * @param {PlannedHistory<Content>} plan
 * @returns {Promise<import('../ports/history-selection.d.mts').MemoryHistorySelection<Content, Message, Reference>>}
 */
export async function materializeMemoryHistory(request, materialize, plan) {
  if (plan.status !== 'selected') return plan;
  const { rows, estimatorVersion } = plan;
  const {
    limits: { attachmentBytes },
    requiredCurrentAttachmentIds = [],
  } = request;
  const unavailable = /** @type {const} */ ({
    status: 'unavailable',
    state: 'unavailable',
    certainty: 'unavailable',
    included: 0,
    omitted: null,
    estimatorVersion,
  });
  let built;
  try {
    built = await materialize({ messages: rows, maxAttachmentBytes: attachmentBytes });
  } catch {
    return unavailable;
  }
  if (built.status === 'required_input_overflow') {
    return {
      status: 'refused',
      reason: 'required_input_overflow',
      certainty: 'estimated',
      estimatorVersion,
    };
  }
  if (
    built.status !== 'ready' ||
    built.messages.length !== rows.length ||
    !validAttachments(rows, built.attachments, attachmentBytes, requiredCurrentAttachmentIds)
  ) {
    return unavailable;
  }
  return {
    status: 'selected',
    state: plan.state,
    certainty: plan.certainty,
    included: plan.included,
    omitted: plan.omitted,
    estimatedInputTokens: plan.estimatedInputTokens,
    estimatorVersion,
    budget: plan.budget,
    rows,
    messages: built.messages,
    attachments: built.attachments,
  };
}

/**
 * @template Required, Content, Message, Reference
 * @param {import('../ports/history-selection.d.mts').MemoryHistoryRequest<Required, Content>} request
 * @param {import('../ports/history-selection.d.mts').MemoryHistoryPorts<Required, Content, Message, Reference>} ports
 * @returns {Promise<import('../ports/history-selection.d.mts').MemoryHistorySelection<Content, Message, Reference>>}
 */
export async function selectMemoryHistory(request, ports) {
  const plan = await planMemoryHistory(request, ports);
  return materializeMemoryHistory(request, ports.materialize, plan);
}

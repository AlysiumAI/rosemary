import { materializeMemoryHistory, planMemoryHistory } from './select-memory-history.mjs';

/** @typedef {import('../ports/checkpoint-assembly.d.mts').MemoryAssemblyBinding} AssemblyBinding */
/** @typedef {import('../ports/checkpoint-assembly.d.mts').MemoryAssemblyFallbackReason} FallbackReason */

/** @param {AssemblyBinding} stored @param {AssemblyBinding} current */
function matchesBinding(stored, current) {
  return (
    stored.configurationDigest.length > 0 &&
    stored.configurationDigest === current.configurationDigest &&
    stored.routeRevision.length > 0 &&
    stored.routeRevision === current.routeRevision &&
    stored.authorizationEpoch === current.authorizationEpoch &&
    stored.entitlementEpoch === current.entitlementEpoch &&
    stored.lineageEpoch === current.lineageEpoch &&
    stored.rolloutGeneration === current.rolloutGeneration
  );
}

/** @param {number} tokens */
function validTokens(tokens) {
  return Number.isSafeInteger(tokens) && tokens >= 0;
}

/**
 * @template Required, Content, Message, Reference
 * @param {import('../ports/checkpoint-assembly.d.mts').MemoryAssemblyRequest<Required, Content>} request
 * @param {import('../ports/checkpoint-assembly.d.mts').MemoryAssemblyPorts<Required, Content, Message, Reference>} ports
 * @returns {Promise<import('../ports/checkpoint-assembly.d.mts').MemoryAssemblyPlan>}
 */
export async function planMemoryAssembly(request, ports) {
  const { history, lifecycle, context } = request;
  if (lifecycle === 'reconnect' || lifecycle === 'stopped') {
    return { status: 'skipped', reason: lifecycle };
  }

  const { anchor, current, limits } = history;
  const { estimator } = ports;
  const local = context.mode === 'request_local';
  const readPage = local ? ports.readRequestLocalPage : ports.readPage;
  const raw = await planMemoryHistory(history, { readPage, estimator }, { legalWindow: 'bounded' });
  if (raw.status !== 'selected') return raw;

  /** @param {typeof raw} plan */
  async function selectedView(plan) {
    const selected = await materializeMemoryHistory(history, ports.materialize, plan);
    if (selected.status !== 'selected') return selected;
    const attachments = selected.attachments.map(({ id, messageId, messageIndex, sizeBytes }) => ({
      id,
      messageId,
      messageIndex,
      sizeBytes,
    }));
    return {
      status: /** @type {const} */ ('selected'),
      currentMessageId: current.id,
      rowIds: selected.rows.map(({ id }) => id),
      attachments,
      historyState: selected.state,
      omitted: selected.omitted,
      estimatorVersion: selected.estimatorVersion,
      estimatedInputTokens: selected.estimatedInputTokens,
      maxInputTokens: selected.budget.maxInputTokens,
    };
  }

  if (context.mode === 'request_local') {
    const selected = await selectedView(raw);
    if (selected.status !== 'selected') return selected;
    return { ...selected, mode: 'request_local' };
  }
  const { checkpoint } = context;
  const intact = raw.state === 'intact';
  // Like prepareTurn, a ready record is used as soon as it exists: the turn sends it and the messages since.
  if (intact && checkpoint.mode !== 'enabled') {
    const selected = await selectedView(raw);
    if (selected.status !== 'selected') return selected;
    return { ...selected, mode: 'whole_history' };
  }

  /**
   * A record this turn can't use never costs it history: when everything fits, everything is still sent, with the
   * reason the record went unused when one was named.
   * @param {FallbackReason} reason
   */
  async function fallback(reason) {
    const selected = await selectedView(raw);
    if (selected.status !== 'selected') return selected;
    if (intact) {
      return {
        ...selected,
        mode: /** @type {const} */ ('whole_history'),
        ...(checkpoint.mode === 'enabled' && checkpoint.checkpointId && { recordUnused: reason }),
      };
    }
    return { ...selected, mode: /** @type {const} */ ('bounded_fallback'), reason };
  }

  if (checkpoint.mode === 'disabled') return fallback('checkpoint_disabled');
  if (!checkpoint.checkpointId) return fallback('checkpoint_missing');

  // These are prior to any materialization and can fail without revealing the record.
  const identity = { historyAnchor: anchor, currentMessageId: current.id };
  let candidate;
  try {
    const result = await ports.readCheckpoint({
      ...identity,
      checkpointId: checkpoint.checkpointId,
    });
    if (result.status !== 'ready') return fallback(`checkpoint_${result.status}`);
    const { metadata } = result;
    if (metadata.conversationId !== anchor.conversationId) return fallback('checkpoint_revoked');
    if (
      metadata.checkpointId !== checkpoint.checkpointId ||
      !metadata.revision ||
      !Number.isSafeInteger(metadata.coveredThrough) ||
      metadata.coveredThrough < 0 ||
      metadata.coveredThrough >= current.sequence ||
      metadata.coveredThrough > anchor.throughSequence
    ) {
      return fallback('checkpoint_stale');
    }

    const reference = {
      checkpointId: metadata.checkpointId,
      revision: metadata.revision,
      coveredThrough: metadata.coveredThrough,
    };
    const authority = await ports.readAuthority({ ...identity, ...reference });
    if (authority.status !== 'ready') return fallback(`checkpoint_${authority.status}`);
    if (!matchesBinding(metadata.binding, authority.binding)) return fallback('checkpoint_stale');

    const lineage = await ports.readLineage({ ...identity, ...reference, limits });
    if (lineage.status !== 'verified') return fallback(`checkpoint_lineage_${lineage.status}`);

    const reachableIds = [...new Set(history.budget.models.map(({ modelId }) => modelId))];
    const qualifiedIds = await ports.qualifiedAnswerModels({
      ...identity,
      ...reference,
      writerContractId: metadata.writerContractId,
      answerModelIds: reachableIds,
    });
    const qualified = new Set(qualifiedIds);
    const answerModelIds = reachableIds.filter((id) => qualified.has(id));
    if (answerModelIds.length === 0) return fallback('checkpoint_unqualified');

    const estimatorMismatch =
      metadata.estimatorVersion !== estimator.version ||
      metadata.modelFamily !== checkpoint.estimationModelFamily;
    const mismatchReserve = estimatorMismatch ? checkpoint.mismatchReserve : 0;
    if (
      mismatchReserve === undefined ||
      (estimatorMismatch && mismatchReserve === 0) ||
      !validTokens(mismatchReserve) ||
      !validTokens(metadata.estimatedTokens) ||
      !validTokens(checkpoint.framingAndOvershootReserve)
    ) {
      return fallback('checkpoint_estimate_unavailable');
    }
    const checkpointTokens =
      metadata.estimatedTokens + checkpoint.framingAndOvershootReserve + mismatchReserve;
    if (!validTokens(checkpointTokens)) return fallback('checkpoint_estimate_unavailable');
    if (checkpointTokens > raw.budget.maxInputTokens - raw.budget.requiredInputTokens) {
      return fallback('checkpoint_over_budget');
    }
    candidate = { reference, answerModelIds, checkpointTokens, estimatorMismatch, lineage };
  } catch {
    return fallback('checkpoint_unavailable');
  }

  const prepared = await planMemoryHistory(
    history,
    {
      readPage,
      estimator: {
        version: estimator.version,
        estimateInput(input, basis) {
          const result = estimator.estimateInput(input, basis);
          if (result.estimate === null || !validTokens(result.estimate)) return result;
          const total = result.estimate + candidate.checkpointTokens;
          return {
            estimate: validTokens(total) ? total : null,
            estimatorVersion: result.estimatorVersion,
          };
        },
      },
    },
    { coveredThrough: candidate.reference.coveredThrough, legalWindow: 'always' }
  );
  if (prepared.status === 'unavailable') return prepared;
  if (prepared.status === 'refused') {
    return prepared.reason === 'required_input_overflow'
      ? fallback('checkpoint_over_budget')
      : prepared;
  }

  const selected = await selectedView(prepared);
  if (selected.status !== 'selected') return selected;
  const hasGap =
    candidate.lineage.gapBeforeReach ||
    selected.historyState === 'budget_limited' ||
    prepared.omittedWithinRead > 0;
  const tailCoverage = hasGap
    ? 'gap'
    : selected.historyState === 'scan_limited'
      ? 'unknown'
      : 'complete';
  return {
    ...selected,
    mode: 'checkpoint_tail',
    checkpoint: candidate.reference,
    answerModelIds: candidate.answerModelIds,
    checkpointTokens: candidate.checkpointTokens,
    estimatorMismatch: candidate.estimatorMismatch,
    tailCoverage,
  };
}

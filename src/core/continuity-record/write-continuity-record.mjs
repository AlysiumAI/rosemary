import { validateContinuityRecord, validatorCarrying } from './validate-continuity-record.mjs';

/** @typedef {import('../../ports/continuity-record.d.mts').ContinuityDroppedEntry} ContinuityDroppedEntry */
/** @typedef {import('../../ports/continuity-record.d.mts').ContinuityFoldUnit} ContinuityFoldUnit */
/** @typedef {import('../../ports/continuity-record.d.mts').ContinuityRecordRejection} ContinuityRecordRejection */
/** @typedef {import('../../ports/continuity-record.d.mts').ContinuitySource} ContinuitySource */
/** @typedef {import('../../ports/continuity-record.d.mts').VerifiedContinuityRecord} VerifiedContinuityRecord */
/** @typedef {import('../../ports/continuity-sizing.d.mts').ContinuityTokenPart} ContinuityTokenPart */
/** @typedef {import('../../ports/continuity-writer.d.mts').ContinuityProviderReply} ContinuityProviderReply */
/** @typedef {import('../../ports/continuity-writer.d.mts').ContinuityWriterFailureReason} FailureReason */
/** @typedef {import('../../ports/continuity-writer.d.mts').ContinuityWriterModel} WriterModel */
/** @typedef {import('../../ports/continuity-writer.d.mts').ContinuityWriterModelIdentity} ModelIdentity */
/** @typedef {import('../../ports/continuity-writer.d.mts').ContinuityWriterInput} WriterInput */
/** @typedef {import('../../ports/continuity-writer.d.mts').ContinuityWriterAttempt} WriterAttempt */
/** @typedef {import('../../ports/continuity-writer.d.mts').ContinuityWriterPorts} WriterPorts */
/** @typedef {import('../../ports/continuity-writer.d.mts').ContinuityWriterRequest} WriterRequest */
/** @typedef {import('../../ports/continuity-writer.d.mts').ContinuityWriterResult} WriterResult */
/** @typedef {Extract<WriterResult, {status: 'failed'}>} Failed */
/** @typedef {{status: 'complete'; candidate: unknown; servedModel: ModelIdentity; model: WriterModel} | {status: 'length'} | {status: 'retryable'} | Failed} AttemptResult */

/**
 * `{ dropped }` for a tally of dropped entries by reason, or nothing when it counts none.
 * @param {Partial<Record<ContinuityRecordRejection, number>>} reasons
 * @returns {{ dropped?: import('../../ports/continuity-writer.d.mts').ContinuityDroppedEntries }}
 */
export function droppedEntries(reasons) {
  const count = Object.values(reasons).reduce((sum, entries) => sum + (entries ?? 0), 0);
  return count > 0 ? { dropped: { count, reasons: { ...reasons } } } : {};
}

/** @param {number} value */
function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

/** @param {number} value */
function wholeNumber(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** @param {ContinuityFoldUnit} unit @returns {ContinuitySource[]} */
function unitSources(unit) {
  if (unit.kind === 'source_event') return [unit.source];
  if (unit.kind === 'greeting') return [unit.opening];
  return unit.kind === 'answered' ? [unit.question, unit.answer] : [unit.question];
}

/** @param {ContinuityFoldUnit} unit */
function firstSequence(unit) {
  return Math.min(...unitSources(unit).map((source) => source.sequence));
}

/** @param {ContinuityFoldUnit} unit */
function lastSequence(unit) {
  return Math.max(...unitSources(unit).map((source) => source.sequence));
}

/** @param {WriterModel} model @param {number} outputTokens The most input one call reads. */
function inputLimit(model, outputTokens) {
  if (outputTokens > model.maxOutputTokens) return null;
  return Math.min(model.sizer.sizing.firstFoldInputTokens, model.contextWindowTokens - outputTokens);
}

/** @param {WriterModel} model @param {readonly ContinuityTokenPart[]} parts @param {number} outputTokens */
function boundedInput(model, parts, outputTokens) {
  const available = inputLimit(model, outputTokens);
  if (available === null) return null;
  const measured = model.sizer.estimate(parts);
  if (measured.status === 'refused') return null;
  return measured.tokens <= available ? measured.tokens : null;
}

/**
 * Build one candidate using the host's visible-source snapshot and qualified model policy.
 * The host supplies generation, timing and durable admission. This module performs no I/O itself.
 * @param {WriterRequest} request
 * @param {WriterPorts} ports
 * @param {(first: ContinuityFoldUnit, next: ContinuityFoldUnit) => boolean} [sameExchange]
 * @returns {Promise<WriterResult>}
 */
export async function writeContinuityRecord(request, ports, sameExchange) {
  return writePlannedRecord(request, ports, (fold, group, models, outputTokens) => {
    const parts = ports.renderPlanningInput([...fold, ...group]);
    return models.some(model => boundedInput(model, parts, outputTokens) !== null);
  }, sameExchange);
}

/**
 * Only the SDK's own compact() can supply a different fit check. Every dispatch still measures the rendered input.
 * @param {WriterRequest} request
 * @param {Omit<WriterPorts, 'renderPlanningInput'>} ports
 * @param {(fold: readonly ContinuityFoldUnit[], group: readonly ContinuityFoldUnit[],
 *   models: readonly WriterModel[], outputTokens: number) => boolean} fits
 * @param {(first: ContinuityFoldUnit, next: ContinuityFoldUnit) => boolean} [sameExchange]
 * @returns {Promise<WriterResult>}
 */
export async function writePlannedRecord(request, ports, fits, sameExchange) {
  const {
    snapshot,
    previous,
    configuredModelId,
    models,
    maxFolds,
    maxAttempts,
    writeOutputTokens,
    condenseOutputTokens,
    lengthRetry,
    timeoutMs,
  } = request;
  const writerProfiles = new Map(models.map((model) => [model.sizer.sizing.modelId, model]));
  let attempts = 0;

  /** @param {Exclude<FailureReason, 'fold_over_budget'>} reason @returns {Failed} */
  function failed(reason) {
    return { status: 'failed', reason, attempts };
  }

  /** @param {number} outputTokens @returns {Failed} */
  function overBudget(outputTokens) {
    const limits = models.map((model) => inputLimit(model, outputTokens) ?? 0);
    return { status: 'failed', reason: 'fold_over_budget', attempts, maxInputTokens: Math.max(0, ...limits) };
  }

  if (
    ![maxFolds, maxAttempts, writeOutputTokens, condenseOutputTokens, timeoutMs].every(
      positiveInteger
    ) ||
    models.length !== writerProfiles.size ||
    models.some(
      (model) =>
        !positiveInteger(model.contextWindowTokens) || !positiveInteger(model.maxOutputTokens)
    )
  ) {
    return failed('invalid_limits');
  }
  if (!writerProfiles.has(configuredModelId)) return failed('no_qualified_writer');
  const validate = previous ? validatorCarrying(previous.record) : validateContinuityRecord;
  if (!validate || (previous && !wholeNumber(previous.coveredThrough))) {
    return failed('invalid_previous_record');
  }
  const lastCovered = previous?.coveredThrough ?? -1;
  // A regenerated reply brings its question. Folding by latest message keeps one cut valid.
  const newUnits = snapshot.units
    .filter((unit) => lastSequence(unit) > lastCovered)
    .sort((a, b) => lastSequence(a) - lastSequence(b));
  if (newUnits.length === 0) return failed('nothing_to_fold');

  // Plan only what this run writes. Each fold needs an attempt; the next run continues the rest.
  /** @type {ContinuityFoldUnit[][]} */
  const folds = [];
  /** @type {ContinuityFoldUnit[]} */
  let fold = [];
  for (let i = 0; i < newUnits.length;) {
    const start = i++;
    while (i < newUnits.length && sameExchange?.(newUnits[start], newUnits[i])) i++;
    const group = newUnits.slice(start, i);
    if (fits(fold, group, models, writeOutputTokens)) {
      for (const unit of group) fold.push(unit);
      continue;
    }
    // Never split, cut or summarize a message. Compaction stops before one too big for a fold.
    if (fold.length === 0) return overBudget(writeOutputTokens);
    folds.push(fold);
    fold = [];
    if (folds.length === Math.min(maxFolds, maxAttempts) || !fits(fold, group, models, writeOutputTokens)) break;
    fold = group;
  }
  if (fold.length > 0) folds.push(fold);

  /** @param {number} count The new units a record covers. @returns {number} The next run starts after it. */
  function coveredAfter(count) {
    const next = newUnits[count];
    return next
      ? Math.max(lastSequence(newUnits[count - 1]), firstSequence(next) - 1)
      : snapshot.throughSequence;
  }

  /**
   * @param {WriterAttempt['kind']} kind
   * @param {WriterInput} input
   * @param {number} maxOutputTokens
   * @returns {Promise<AttemptResult>}
   */
  async function runAttempt(kind, input, maxOutputTokens) {
    if (attempts >= maxAttempts) return failed('attempt_limit');
    if (!positiveInteger(maxOutputTokens)) return failed('length_limit');

    const parts = ports.renderInput(input);
    /** @type {Set<string>} */
    const eligible = new Set();
    let maxInputTokens = 0;
    for (const [modelId, model] of writerProfiles) {
      const size = boundedInput(model, parts, maxOutputTokens);
      if (size === null) continue;
      eligible.add(modelId);
      maxInputTokens = Math.max(maxInputTokens, size);
    }
    if (eligible.size === 0) return overBudget(maxOutputTokens);

    const selection = ports.select({
      configuredModelId,
      allowlistedModelIds: [...eligible.keys()],
      estimatedInputTokens: maxInputTokens,
      maxOutputTokens,
    });
    if (selection.outcome === 'unavailable') return failed('no_qualified_writer');
    const gateway = selection.providerOptions.gateway;
    const selected = [selection.primaryModelId, ...(gateway?.models ?? [])];
    if (selected.some((modelId) => !eligible.has(modelId))) return failed('no_qualified_writer');

    /** @type {string} */
    let attemptKey;
    /** @type {string} */
    let tag;
    try {
      const admission = await ports.reserve({
        kind,
        ordinal: attempts + 1,
        configuredModelId: selection.primaryModelId,
        allowedModelIds: selected,
        maxInputTokens,
        maxOutputTokens,
        timeoutMs,
      });
      if (admission.status !== 'admitted') return failed('admission_refused');
      attemptKey = admission.attemptKey;
      const claim = await ports.claimDispatch(attemptKey);
      if (claim.status !== 'dispatch') return failed('admission_refused');
      tag = claim.gatewayTag;
    } catch {
      return failed('admission_refused');
    }

    /** @type {'provider_error' | 'timeout' | undefined} */
    let failure;
    /** @type {ContinuityProviderReply | undefined} */
    let reply;
    /** @type {ModelIdentity | undefined} */
    let servedModel;
    if (/^[a-zA-Z0-9_-]{32}$/u.test(tag)) {
      attempts += 1;
      try {
        const outcome = await ports.withinDeadline(timeoutMs, (signal) =>
          ports.generate(
            {
              modelId: selection.primaryModelId,
              parts,
              maxOutputTokens,
              maxRetries: 0,
              providerOptions: {
                ...selection.providerOptions,
                gateway: { ...gateway, tags: [tag] },
              },
            },
            signal
          )
        );
        if (outcome.status === 'timeout') {
          failure = 'timeout';
        } else {
          reply = outcome.reply;
          servedModel = ports.confirmServedModel(reply.routingMetadata);
        }
      } catch {
        failure = 'provider_error';
      }
    }

    try {
      await ports.report(attemptKey, {
        ...(reply ? reply.usage : { status: 'unknown' }),
        ...(reply?.generationId ? { generationId: reply.generationId } : {}),
        ...(servedModel ? { servedModel } : {}),
      });
    } catch {
      return failed('settlement_unavailable');
    }
    if (failure) return failed(failure);
    if (!reply) return failed('admission_refused');
    if (reply.status === 'failed') return failed('provider_error');
    if (reply.status === 'partial') return failed('partial_output');
    if (reply.status === 'retryable') {
      const usage = reply.usage;
      return usage.status === 'known' &&
        usage.usage.inputTokens === 0 &&
        usage.usage.outputTokens === 0 &&
        usage.usage.providerCostUsd === 0
        ? { status: 'retryable' }
        : failed('provider_error');
    }
    const model = servedModel && writerProfiles.get(servedModel.modelId);
    if (!servedModel || !model || !selected.includes(servedModel.modelId)) {
      return failed('unverified_model');
    }
    return reply.status === 'complete'
      ? { status: 'complete', candidate: reply.candidate, servedModel, model }
      : { status: 'length' };
  }

  /**
   * @param {Exclude<WriterAttempt['kind'], 'transient_retry'>} kind
   * @param {WriterInput} input
   * @param {number} outputTokens
   */
  async function runPhase(kind, input, outputTokens) {
    let reply = await runAttempt(kind, input, outputTokens);
    for (let retry = 0; retry < 2 && reply.status === 'retryable'; retry += 1) {
      reply = await runAttempt('transient_retry', input, outputTokens);
    }
    return reply.status === 'retryable' ? failed('provider_error') : reply;
  }

  /** @type {ContinuitySource[]} */
  const includedSources = [];
  /** @type {VerifiedContinuityRecord | undefined} */
  let prior = previous?.record;
  /** @type {WriterResult | undefined} */
  let result;
  let covered = 0;
  /** The entries the written folds' validations dropped, by reason. @type {Partial<Record<ContinuityRecordRejection, number>>} */
  const dropped = {};
  for (const units of folds) {
    for (const unit of units) includedSources.push(...unitSources(unit));
    /** This fold's dropped entries, which count once the fold is written. @type {ContinuityDroppedEntry[]} */
    const foldDropped = [];
    /** @type {WriterInput} */
    const input = {
      kind: 'write',
      units,
      prior,
      targetTokens: Math.min(...models.map(({ sizer }) => sizer.sizing.writerBudgetTokens)),
      maxCharacters: Math.min(...models.map(({ sizer }) => sizer.sizing.writerBudgetCharacters)),
    };
    let reply = await runPhase('writer', input, writeOutputTokens);
    if (reply.status === 'length' && lengthRetry !== false) {
      reply = await runPhase('length_retry', input, writeOutputTokens * 2);
    }

    for (let pass = 0; ; pass += 1) {
      if (reply.status === 'failed') {
        // Out of attempts: save the folds already written, and the next run continues.
        return reply.reason === 'attempt_limit' && result ? { ...result, attempts } : reply;
      }
      if (reply.status === 'length') return failed('length_limit');
      const checked = validate(reply.candidate, { ...snapshot, sources: includedSources });
      if (checked.status === 'rejected') return failed('invalid_record');
      foldDropped.push(...(checked.dropped ?? []));
      const sized = reply.model.sizer.checkRecord([
        { kind: 'structured', text: JSON.stringify(checked.record) },
      ]);
      if (sized.status === 'refused') return failed('record_size_unavailable');
      if (sized.status === 'fits') {
        prior = checked.record;
        covered += units.length;
        for (const { reason } of foldDropped) dropped[reason] = (dropped[reason] ?? 0) + 1;
        result = {
          status: 'written',
          record: prior,
          coveredThrough: coveredAfter(covered),
          servedModel: reply.servedModel,
          sizing: sized.sizing,
          recordTokens: sized.tokens,
          attempts,
          ...droppedEntries(dropped),
        };
        break;
      }

      if (pass >= 2) return failed('condense_exhausted');
      const target = pass === 0 ? 'firstCondenseTarget' : 'secondCondenseTarget';
      reply = await runPhase(
        'condense',
        {
          kind: 'condense',
          units: [],
          prior: checked.record,
          targetTokens: Math.min(...models.map(({ sizer }) => sizer.sizing[`${target}Tokens`])),
          maxCharacters: Math.min(...models.map(({ sizer }) => sizer.sizing[`${target}Characters`])),
        },
        condenseOutputTokens
      );
    }
  }

  return result ?? failed('nothing_to_fold');
}

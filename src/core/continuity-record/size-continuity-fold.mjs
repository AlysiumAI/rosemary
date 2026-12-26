import { planContinuityFolds } from './prepare-continuity-snapshot.mjs';

/** @typedef {import('../../ports/continuity-record.d.mts').ContinuitySnapshot} ContinuitySnapshot */
/** @typedef {import('../../ports/continuity-sizing.d.mts').ContinuityCalibrationRequest} ContinuityCalibrationRequest */
/** @typedef {import('../../ports/continuity-sizing.d.mts').ContinuityMeasurement} ContinuityMeasurement */
/** @typedef {import('../../ports/continuity-sizing.d.mts').ContinuitySizer} ContinuitySizer */
/** @typedef {import('../../ports/continuity-sizing.d.mts').ContinuitySizerResult} ContinuitySizerResult */
/** @typedef {import('../../ports/continuity-sizing.d.mts').ContinuitySizingRefusal} ContinuitySizingRefusal */
/** @typedef {import('../../ports/continuity-sizing.d.mts').ContinuitySizingRefused} ContinuitySizingRefused */
/** @typedef {import('../../ports/continuity-sizing.d.mts').ContinuityTokenEstimator} ContinuityTokenEstimator */
/** @typedef {import('../../ports/continuity-sizing.d.mts').ContinuityTokenPart} ContinuityTokenPart */
/** @typedef {import('../../ports/continuity-sizing.d.mts').RenderContinuityFold} RenderContinuityFold */
/** @typedef {import('../../ports/continuity-sizing.d.mts').SizedContinuityFoldPlan} SizedContinuityFoldPlan */

const REFERENCE_PROSE_CHARACTERS = Object.freeze({
  recordCapTokens: 12_000,
  writerBudgetTokens: 10_800,
  softCapTokens: 15_000,
  firstCondenseTargetTokens: 9_600,
  secondCondenseTargetTokens: 7_800,
  firstFoldInputTokens: 64_000,
});
// The record sizes above are 100%, 90%, 125%, 80% and 65% of this record cap; one rewrite's read doesn't scale.
const REFERENCE_RECORD_CHARACTERS = 12_000;

/** @param {ContinuitySizingRefusal} reason @returns {ContinuitySizingRefused} */
function refused(reason) {
  return { status: 'refused', reason };
}

/** @param {number | null} count @returns {count is number} */
function isTokenCount(count) {
  return count !== null && Number.isSafeInteger(count) && count >= 0;
}

/** @param {number} characters @returns {readonly ContinuityTokenPart[]} */
function referenceProse(characters) {
  // The v1 token estimate measures a prose reference from its length and selected calibration.
  return [{ kind: 'prose', text: 'x'.repeat(characters) }];
}

/**
 * Convert every tested character reference separately into the selected writer's own tokens.
 * Caller-supplied model, context window, output reserve and calibration evidence bind the result.
 * @param {ContinuityCalibrationRequest} request
 * @param {ContinuityTokenEstimator} estimateTokens
 * @returns {ContinuitySizerResult}
 */
export function createContinuitySizer(request, estimateTokens) {
  const { modelId, contextWindowTokens, reservedOutputTokens, calibrationId } = request;
  const { recordCharacters = REFERENCE_RECORD_CHARACTERS, conservativeBound = false } = request;
  if (
    !modelId.trim() ||
    modelId.trim() !== modelId ||
    !calibrationId.trim() ||
    !isTokenCount(contextWindowTokens) ||
    !isTokenCount(reservedOutputTokens) ||
    reservedOutputTokens >= contextWindowTokens ||
    !isTokenCount(recordCharacters) ||
    recordCharacters === 0
  ) {
    return refused('invalid_configuration');
  }
  /** @type {Record<keyof typeof REFERENCE_PROSE_CHARACTERS, number>} */
  const referenceCharacters = { ...REFERENCE_PROSE_CHARACTERS };
  for (const field of /** @type {const} */ (['recordCapTokens', 'writerBudgetTokens', 'softCapTokens', 'firstCondenseTargetTokens', 'secondCondenseTargetTokens'])) {
    referenceCharacters[field] = Math.floor(REFERENCE_PROSE_CHARACTERS[field] * recordCharacters / REFERENCE_RECORD_CHARACTERS);
  }

  /** @param {readonly ContinuityTokenPart[]} parts */
  function estimate(parts) {
    try {
      return estimateTokens(parts, modelId);
    } catch {
      return null;
    }
  }

  const initial = estimate(referenceProse(referenceCharacters.recordCapTokens));
  // A conservative bound the caller accepts is sized as it is: an upper bound, never a calibration.
  const bound = conservativeBound && initial?.quality === 'conservative_bound';
  if (initial && !bound && (initial.family === null || initial.quality === 'conservative_bound')) {
    return refused('unknown_model');
  }
  if (
    !initial ||
    (initial.quality !== 'calibrated' && !bound) ||
    !initial.family ||
    !initial.estimatorVersion ||
    initial.marginApplied === null ||
    !Number.isFinite(initial.marginApplied) ||
    initial.marginApplied < 1 ||
    !isTokenCount(initial.estimate)
  ) {
    return refused('estimate_unavailable');
  }
  const { quality, family, estimatorVersion, marginApplied } = initial;

  /** @param {readonly ContinuityTokenPart[]} parts @returns {ContinuityMeasurement} */
  function measure(parts) {
    const result = estimate(parts);
    if (!result || result.quality !== quality || !isTokenCount(result.estimate)) {
      return refused('estimate_unavailable');
    }
    if (
      result.family !== family ||
      result.estimatorVersion !== estimatorVersion ||
      result.marginApplied !== marginApplied
    ) {
      return refused('calibration_changed');
    }
    return { status: 'estimated', tokens: result.estimate };
  }

  /** @type {Record<keyof typeof REFERENCE_PROSE_CHARACTERS, number>} */
  const thresholds = { ...REFERENCE_PROSE_CHARACTERS, recordCapTokens: initial.estimate };
  const fields = /** @type {(keyof typeof REFERENCE_PROSE_CHARACTERS)[]} */ (
    Object.keys(REFERENCE_PROSE_CHARACTERS)
  );
  for (const field of fields) {
    if (field === 'recordCapTokens') continue;
    const measurement = measure(referenceProse(referenceCharacters[field]));
    if (measurement.status === 'refused') return measurement;
    thresholds[field] = measurement.tokens;
  }

  const order = [
    thresholds.secondCondenseTargetTokens,
    thresholds.firstCondenseTargetTokens,
    thresholds.writerBudgetTokens,
    thresholds.recordCapTokens,
    thresholds.softCapTokens,
    thresholds.firstFoldInputTokens,
  ];
  if (order.some((tokens, index) => tokens <= 0 || (index > 0 && tokens < order[index - 1]))) {
    return refused('invalid_thresholds');
  }

  const sizing = Object.freeze({
    modelId,
    estimatorVersion,
    calibrationId,
    family,
    marginApplied,
    ...thresholds,
    firstFoldInputTokens: Math.min(
      thresholds.firstFoldInputTokens,
      contextWindowTokens - reservedOutputTokens
    ),
    writerBudgetCharacters: referenceCharacters.writerBudgetTokens,
    firstCondenseTargetCharacters: referenceCharacters.firstCondenseTargetTokens,
    secondCondenseTargetCharacters: referenceCharacters.secondCondenseTargetTokens,
  });

  return {
    status: 'ready',
    sizing,
    estimate: measure,
    checkRecord(parts) {
      const measurement = measure(parts);
      if (measurement.status === 'refused') return measurement;
      return {
        status: measurement.tokens <= sizing.softCapTokens ? 'fits' : 'over_soft_cap',
        tokens: measurement.tokens,
        sizing,
      };
    },
  };
}

/**
 * The host renders each proposed fold, including writer framing and prior-record input.
 * An unavailable estimate refuses the entire plan rather than treating it as an oversized turn.
 * @param {ContinuitySnapshot} snapshot
 * @param {ContinuitySizer} sizer
 * @param {RenderContinuityFold} renderInput
 * @returns {SizedContinuityFoldPlan}
 */
export function planSizedContinuityFolds(snapshot, sizer, renderInput) {
  /** @type {ContinuitySizingRefused | undefined} */
  let refusal;

  const plan = planContinuityFolds(snapshot, (units) => {
    if (refusal) return false;
    const measurement = sizer.estimate(renderInput(units));
    if (measurement.status === 'refused') {
      refusal = measurement;
      return false;
    }
    return measurement.tokens <= sizer.sizing.firstFoldInputTokens;
  });

  if (refusal) return refusal;
  return plan.status === 'refused'
    ? { ...plan, maxInputTokens: sizer.sizing.firstFoldInputTokens }
    : plan;
}

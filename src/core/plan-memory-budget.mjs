/** @typedef {import('../ports/budget.d.mts').MemoryBudgetPlan} MemoryBudgetPlan */

/** @param {number} value */
function validTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * @template Input
 * @param {import('../ports/budget.d.mts').MemoryBudgetRequest<Input>} request
 * @param {import('../ports/budget.d.mts').MemoryBudgetEstimator<Input>} estimator
 * @returns {MemoryBudgetPlan}
 */
export function planMemoryBudget(request, estimator) {
  const {
    tightest: { ceiling, textFactors },
    models,
    conservativeFallbackCeiling,
    requiredInput,
    outputReserve,
    toolResultReserve,
    searchReserve = 0,
  } = request;
  const { version: estimatorVersion } = estimator;
  /** @type {MemoryBudgetPlan} */
  const unavailable = {
    status: 'refused',
    reason: 'budget_unavailable',
    certainty: 'unavailable',
    estimatorVersion,
  };

  if (
    models.length === 0 ||
    ceiling === null ||
    !validTokenCount(ceiling) ||
    ceiling === 0 ||
    !textFactors ||
    ![textFactors.prose, textFactors.structured, textFactors.code].every(
      (factor) => Number.isFinite(factor) && factor > 0
    ) ||
    !validTokenCount(outputReserve) ||
    !validTokenCount(toolResultReserve) ||
    !validTokenCount(searchReserve) ||
    !validTokenCount(outputReserve + toolResultReserve + searchReserve) ||
    estimatorVersion.length === 0
  ) {
    return unavailable;
  }

  /** @type {number | null} */
  let priceStepThreshold = null;
  for (const { priceStep } of models) {
    if (priceStep.state === 'none_published') continue;
    const threshold =
      priceStep.state === 'threshold' ? priceStep.threshold : conservativeFallbackCeiling;
    if (threshold === null || !validTokenCount(threshold) || threshold === 0) return unavailable;
    if (priceStepThreshold === null || threshold < priceStepThreshold)
      priceStepThreshold = threshold;
  }

  const estimated = estimator.estimateInput(requiredInput, { models, textFactors });
  const requiredInputTokens = estimated.estimate;
  if (
    estimated.estimatorVersion !== estimatorVersion ||
    requiredInputTokens === null ||
    !validTokenCount(requiredInputTokens)
  ) {
    return unavailable;
  }

  const unreservedCeiling = ceiling - outputReserve - toolResultReserve - searchReserve;
  const priceStepLimit = priceStepThreshold === null ? unreservedCeiling : priceStepThreshold - 1;
  const maxInputTokens = Math.max(0, Math.min(unreservedCeiling, priceStepLimit));
  const resolved = {
    estimatorVersion,
    certainty: /** @type {const} */ ('estimated'),
    requiredInputTokens,
    maxInputTokens,
    basis: {
      models,
      textFactors,
      ceiling,
      outputReserve,
      toolResultReserve,
      priceStepThreshold,
      priceStepCapApplied: priceStepLimit < unreservedCeiling,
    },
  };

  if (unreservedCeiling < 0 || requiredInputTokens > maxInputTokens) {
    return { ...resolved, status: 'refused', reason: 'required_input_overflow' };
  }
  return {
    ...resolved,
    status: 'ready',
    remainingHistoryTokens: maxInputTokens - requiredInputTokens,
  };
}

/** @typedef {import('../ports/prompt-cache.d.mts').MemoryPromptCacheRequest} MemoryPromptCacheRequest */
/** @typedef {import('../ports/prompt-cache.d.mts').MemoryPromptCachePlan} MemoryPromptCachePlan */

/**
 * @param {MemoryPromptCacheRequest} request
 * @returns {MemoryPromptCachePlan}
 */
export function planMemoryPromptCache(request) {
  const { historyEnabled, carriesCheckpoint, checkpointQualification, providerCaching, qualification, route, parts } =
    request;
  const knownCaching = providerCaching === 'explicit' || providerCaching === 'implicit';
  const cachingType = knownCaching ? providerCaching : 'unknown';

  if (historyEnabled !== true) {
    return {
      status: 'ineligible',
      reason: 'history_off',
      affinity: 'off',
      providerCaching: cachingType,
    };
  }
  // A turn that carries a record stays off unless the host qualified record-carrying requests for this scope.
  if (carriesCheckpoint !== false && checkpointQualification !== 'qualified') {
    return {
      status: 'ineligible',
      reason: 'checkpoint_carried',
      affinity: 'off',
      providerCaching: cachingType,
    };
  }
  if (!knownCaching) {
    return {
      status: 'ineligible',
      reason: 'unknown_caching_type',
      affinity: 'off',
      providerCaching: 'unknown',
    };
  }

  if (route === 'fallback') {
    return {
      status: 'ineligible',
      reason: 'fallback_route',
      affinity: 'default',
      providerCaching,
    };
  }
  if (qualification !== 'qualified') {
    return {
      status: 'ineligible',
      reason: qualification ?? 'missing_entry',
      affinity: 'default',
      providerCaching,
    };
  }

  const previous = request.previousStablePrefix;
  let matchingPreviousParts = previous ? 0 : null;
  let prefixLength = 0;
  for (const part of parts) {
    if (part.stability !== 'stable' || !part.identity) break;
    if (matchingPreviousParts === prefixLength && part.identity === previous?.[prefixLength]) {
      matchingPreviousParts += 1;
    }
    prefixLength += 1;
  }
  if (prefixLength === 0) {
    return {
      status: 'ineligible',
      reason: 'no_stable_prefix',
      affinity: 'default',
      providerCaching,
    };
  }

  return {
    status: 'eligible',
    affinity: 'scoped',
    providerCaching,
    prefixLength,
    matchingPreviousParts,
  };
}

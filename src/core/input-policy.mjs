/** @typedef {import('../ports/input-policy.d.mts').MemoryInputPolicy} Policy */
/** @typedef {import('../ports/input-policy.d.mts').MemoryInputCandidate} Candidate */
/** @typedef {import('../ports/input-policy.d.mts').MemoryInputCount} Count */

/** @param {number} value */
const valid = value => Number.isSafeInteger(value) && value >= 0;
/** @param {string} value */
const named = value => typeof value === 'string' && value.trim() !== '';

/**
 * Resolve once per attempt. The request can supply a different route, but cannot relax instance limits.
 * @param {{ instance?: Policy, request?: Policy, model: string, contextWindowTokens: number,
 *   maxOutputTokens: number, maxInputTokens?: number }} input
 */
export function resolveInputPolicy({ instance, request, model, contextWindowTokens, maxOutputTokens, maxInputTokens }) {
  const policy = request === undefined ? instance : request;
  for (const p of [instance, request]) {
    if (p === undefined) continue;
    if (!p || (p.baseTierOnly !== undefined && typeof p.baseTierOnly !== 'boolean')
      || (p.maxInputTokens === undefined ? !p.baseTierOnly : !valid(p.maxInputTokens) || !p.maxInputTokens))
      return 'invalid_input_policy';
  }
  if (!policy) return 'route_unavailable';
  const limits = resolveInputLimits({
    route: policy.route, model, contextWindowTokens, maxOutputTokens,
    maxInputTokens: Math.min(maxInputTokens ?? Infinity, instance?.maxInputTokens ?? Infinity, request?.maxInputTokens ?? Infinity),
    baseTierOnly: instance?.baseTierOnly || request?.baseTierOnly,
  });
  if (typeof limits === 'string') return limits;
  if (typeof policy.countInput !== 'function') return 'input_count_unavailable';
  return { ...limits, countInput: policy.countInput };
}

/** @param {{route: Policy['route'], model: string, contextWindowTokens: number, maxOutputTokens: number,
 * maxInputTokens: number, baseTierOnly?: boolean}} input */
export function resolveInputLimits({ route, model, contextWindowTokens, maxOutputTokens, maxInputTokens: caller, baseTierOnly: tier }) {
  if (!route || route.modelId !== model || !named(route.routeId) || !named(route.version)
    || !valid(route.contextWindowTokens) || !route.contextWindowTokens || !valid(contextWindowTokens) || !contextWindowTokens)
    return 'route_unavailable';
  const step = route.priceStep;
  if (!named(route.priceVersion) || !(step?.state === 'threshold' ? valid(step.threshold) && step.threshold > 0
    : step?.state === 'none_published' || (!tier && step?.state === 'unknown'))) return 'price_unavailable';

  const modelInputTokens = Math.max(0, Math.min(contextWindowTokens, route.contextWindowTokens) - maxOutputTokens);
  const base = tier && step.state === 'threshold' ? step.threshold - 1 : Infinity;
  return {
    route: Object.freeze({ ...route, priceStep: Object.freeze({ ...step }) }),
    limits: {
      contextWindowTokens: Math.min(contextWindowTokens, route.contextWindowTokens),
      modelInputTokens, callerInputTokens: Number.isFinite(caller) ? caller : null,
      baseTierInputTokens: Number.isFinite(base) ? base : null,
      maxInputTokens: Math.min(modelInputTokens, caller, base),
    },
  };
}

/** @param {Count} answer */
export function checkedCount(answer) {
  const { kind, uncachedTokens, cacheReadTokens, cacheWriteTokens } = answer ?? {};
  const total = uncachedTokens + cacheReadTokens + cacheWriteTokens;
  if ((kind !== 'exact' && kind !== 'upper_bound') || !total || ![uncachedTokens, cacheReadTokens, cacheWriteTokens, total].every(valid))
    return null;
  return { count: { kind, uncachedTokens, cacheReadTokens, cacheWriteTokens }, verifiedInputTokens: total };
}

/**
 * @param {Policy['countInput']} countInput
 * @param {Candidate} candidate
 * @returns {Promise<{count: Count | null, verifiedInputTokens: number | null}>}
 */
export async function measureInput(countInput, candidate) {
  const unavailable = { count: null, verifiedInputTokens: null };
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    const started = performance.now();
    const answer = await Promise.race([countInput(candidate), new Promise((_, reject) => { timer = setTimeout(reject, 1000); })]);
    if (!answer || performance.now() - started > 1000) return unavailable;
    return checkedCount(answer) ?? unavailable;
  } catch {
    return unavailable;
  } finally {
    clearTimeout(timer);
  }
}

import { reserveConversationSpend, settleConversationSpend } from './conversation-spend.mjs';
import { checkedCount, resolveInputLimits } from './input-policy.mjs';

/** @typedef {import('../ports/transport.d.mts').MemoryTransport} Transport */
/** @typedef {import('../ports/transport.d.mts').MemoryDispatch<unknown>} Result */
/** @param {Extract<Result, {status:'refused'}>['reason']} reason */
const refuse = reason => ({ status: /** @type {const} */ ('refused'), reason });
/** @param {number} n */
const positive = n => Number.isSafeInteger(n) && n > 0;

/** @param {Transport} options */
async function prepare({ url, init, policy, inputPlan, verify, spend }) {
  let billing;
  if (spend !== undefined) {
    if (!spend?.attempt || typeof spend.ledger?.apply !== 'function') return 'invalid_attempt';
    const { accountId, conversationId, deliveryId, attemptId, retryOf, kind } = spend.attempt;
    billing = { ledger: { apply: spend.ledger.apply.bind(spend.ledger) },
      identity: { accountId, conversationId, deliveryId, attemptId, kind, ...(retryOf === undefined ? {} : { retryOf }) } };
  }
  const { method, body, signal } = init;
  if (method !== 'POST' || typeof body !== 'string' || !body || typeof url !== 'string'
      || !/^https?:\/\//.test(url) || new URL(url).href !== url || url.includes('#')
      || typeof verify !== 'function') return 'unverifiable_request';
  const headers = Object.freeze(Object.fromEntries(new Headers(init.headers)));
  const wire = Object.freeze({ method, headers, body, signal, redirect: /** @type {const} */ ('error') });
  const { maxInputTokens, baseTierOnly } = policy;
  const route = { ...policy.route, priceStep: { ...policy.route.priceStep } };
  if ((maxInputTokens !== undefined && !positive(maxInputTokens))
      || (baseTierOnly !== undefined && typeof baseTierOnly !== 'boolean')
      || (inputPlan !== undefined && !positive(inputPlan.maxInputTokens))) return 'invalid_input_policy';
  const contextWindowTokens = inputPlan === undefined ? route.contextWindowTokens : inputPlan.contextWindowTokens;
  const cap = Math.min(maxInputTokens ?? Infinity, inputPlan?.maxInputTokens ?? Infinity);
  const bytes = new TextEncoder().encode(JSON.stringify([
    route.routeId, route.modelId, route.version, route.priceVersion, url, method, headers, body,
  ]));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const requestId = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  const request = Object.freeze({ requestId, url, init: wire });
  return { request, verify, billing, policy: { route, maxInputTokens: cap, baseTierOnly, contextWindowTokens } };
}

/** @typedef {Exclude<Awaited<ReturnType<typeof prepare>>, string>} Prepared */
/** @param {Prepared} prepared */
function inspect({ request, verify, policy: { route, maxInputTokens, baseTierOnly, contextWindowTokens } }) {
  const { requestId } = request;
  const proof = verify(request);
  if (proof?.singleAttempt !== true || proof.requestId !== requestId) return 'unverifiable_request';
  const { route: actual, maxOutputTokens, maxUnits } = proof;
  if (!positive(maxOutputTokens)) return 'unverifiable_request';
  if (!actual || !route.modelId?.trim() || actual.modelId !== route.modelId || actual.routeId !== route.routeId
      || actual.version !== route.version || actual.contextWindowTokens !== route.contextWindowTokens) return 'route_unavailable';
  if (actual.priceVersion !== route.priceVersion || actual.priceStep?.state !== route.priceStep?.state
      || (actual.priceStep?.state === 'threshold' && route.priceStep?.state === 'threshold'
        && actual.priceStep.threshold !== route.priceStep.threshold)) return 'price_unavailable';
  const resolved = resolveInputLimits({ route, model: route.modelId, contextWindowTokens, maxOutputTokens, maxInputTokens, baseTierOnly });
  if (typeof resolved === 'string') return resolved;
  const measured = checkedCount(proof.count);
  if (!measured) return 'input_count_unavailable';
  if (measured.verifiedInputTokens > resolved.limits.maxInputTokens) return 'input_overflow';
  return { ...measured, maxUnits, maxOutputTokens };
}

/**
 * @template T
 * @param {Transport} options
 * @param {(url: string, init: import('../ports/transport.d.mts').MemoryWireRequest['init']) => T | PromiseLike<T>} send
 * @returns {Promise<import('../ports/transport.d.mts').MemoryDispatch<T>>}
 */
export async function dispatchMemoryRequest(options, send) {
  try {
    if (typeof send !== 'function') return refuse('unverifiable_request');
    const prepared = await prepare(options);
    if (typeof prepared === 'string') return refuse(prepared);
    const { request: { url, init, requestId }, policy: { route } } = prepared;
    if (init.signal?.aborted) return refuse('cancelled');
    const checked = inspect(prepared);
    if (typeof checked === 'string') return refuse(checked);
    const { count, verifiedInputTokens, maxUnits } = checked;
    const measured = { count, verifiedInputTokens };
    const { billing } = prepared;
    if (!billing) {
      if (init.signal?.aborted) return refuse('cancelled');
      try {
        return { status: 'dispatched', value: await send(url, init), ...measured };
      } catch {
        return { status: 'uncertain', reason: 'send_failed' };
      }
    }
    if (maxUnits === undefined) return refuse('invalid_attempt');
    const { routeId, modelId, priceVersion } = route;
    const { ledger, identity } = billing;
    const attempt = Object.freeze({ ...identity, routeId, modelId, priceVersion, requestId, maxUnits });
    const hold = await reserveConversationSpend(ledger, attempt);
    if (hold.status === 'refused') return hold;
    if (init.signal?.aborted) {
      const cancelled = await hold.cancel();
      return cancelled.status === 'refused' ? cancelled : refuse('cancelled');
    }
    const result = await hold.dispatch(async () => {
      // Authorization can suspend. Revalidate current facts synchronously at the last possible point.
      let current;
      try { current = inspect(prepared); } catch { return refuse('unverifiable_request'); }
      if (init.signal?.aborted) return refuse('cancelled');
      if (typeof current === 'string' || current.maxUnits !== maxUnits || current.maxOutputTokens !== checked.maxOutputTokens
          || JSON.stringify(current.count) !== JSON.stringify(count)) return refuse('quote_changed');
      return { status: /** @type {const} */ ('dispatched'), value: await send(url, init), ...measured };
    });
    if (result.status === 'refused') return result;
    if (result.status === 'uncertain') return { ...result, attempt };
    if (result.value.status === 'refused') {
      // We alone own the send and never invoked it. This is an observed zero.
      const closed = await settleConversationSpend(ledger, attempt, { status: 'measured', units: 0 });
      return closed.status === 'refused' ? closed : result.value;
    }
    return { ...result.value, attempt };
  } catch {
    return refuse('unverifiable_request');
  }
}

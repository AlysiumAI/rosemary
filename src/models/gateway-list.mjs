/** @typedef {import('../ports/model-facts.d.mts').ModelFactsFetch} ModelFactsFetch */
/** @typedef {import('../ports/model-facts.d.mts').ModelPriceStep} ModelPriceStep */
/** @typedef {{ contextWindowTokens: number; maxOutputTokens?: number; priceStep: ModelPriceStep }} GatewayFacts */

export const GATEWAY_MODELS_URL = 'https://ai-gateway.vercel.sh/v1/models';
const FETCH_TIMEOUT_MS = 10_000;

/** @param {unknown} value @returns {value is Record<string, any>} */
export const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** @param {unknown} value @returns {value is number} */
export const tokenCount = (value) => Number.isSafeInteger(value) && Number(value) > 0;

/**
 * The step is where a higher input rate starts. Tiers that never rise publish no step.
 * @param {unknown} tiers
 * @returns {ModelPriceStep}
 */
function readPriceStep(tiers) {
  if (tiers === undefined || (Array.isArray(tiers) && tiers.length === 0)) return { state: 'none_published' };
  if (!Array.isArray(tiers)) return { state: 'unknown' };
  const rates = [];
  for (const tier of tiers) {
    // The Gateway sometimes leaves out the first tier's start, which is 0.
    const min = isRecord(tier) ? tier.min ?? 0 : null;
    const cost = !isRecord(tier)
      ? NaN
      : typeof tier.cost === 'number'
        ? tier.cost
        : typeof tier.cost === 'string' && tier.cost.trim() !== ''
          ? Number(tier.cost)
          : NaN;
    if (!Number.isSafeInteger(min) || min < 0 || !Number.isFinite(cost) || cost < 0) return { state: 'unknown' };
    rates.push({ min, cost });
  }
  rates.sort((a, b) => a.min - b.min);
  for (let index = 1; index < rates.length; index++) {
    if (rates[index].cost > rates[index - 1].cost) {
      const threshold = rates[index].min;
      return threshold > 0 ? { state: 'threshold', threshold } : { state: 'unknown' };
    }
  }
  return { state: 'none_published' };
}

/**
 * Read the facts the SDK uses from a Gateway model list, `{ data: [...] }`.
 * Throws unless the list is a good copy: one with at least one model that has a window.
 * @param {unknown} list
 * @returns {Map<string, GatewayFacts>}
 */
export function readGatewayModels(list) {
  if (!isRecord(list) || !Array.isArray(list.data)) throw new TypeError('The Gateway model list has no data array');
  /** @type {Map<string, GatewayFacts>} */
  const models = new Map();
  for (const row of list.data) {
    if (!isRecord(row) || typeof row.id !== 'string' || !tokenCount(row.context_window)) continue;
    models.set(row.id, {
      contextWindowTokens: row.context_window,
      ...(tokenCount(row.max_tokens) ? { maxOutputTokens: row.max_tokens } : {}),
      priceStep: readPriceStep(isRecord(row.pricing) ? row.pricing.input_tiers : undefined),
    });
  }
  if (models.size === 0) throw new TypeError('The Gateway model list has no model with a context window');
  return models;
}

/**
 * Keep only the fields `readGatewayModels` reads, under the Gateway's own names, for the shipped copy.
 * @param {Record<string, any>} row
 */
export const trimGatewayRow = ({ id, context_window, max_tokens, pricing }) => ({
  id,
  context_window,
  ...(max_tokens === undefined ? {} : { max_tokens }),
  ...(pricing?.input_tiers === undefined ? {} : { pricing: { input_tiers: pricing.input_tiers } }),
});

/**
 * Fetch the Gateway's public model list. It needs no key and makes no model call.
 * @param {ModelFactsFetch} fetchList
 * @returns {Promise<unknown>}
 */
export async function fetchGatewayModelList(fetchList) {
  const response = await fetchList(GATEWAY_MODELS_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`The Gateway model list answered ${response.status}`);
  return response.json();
}

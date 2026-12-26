import { fetchGatewayModelList, isRecord, readGatewayModels, tokenCount } from './gateway-list.mjs';
import { gatewayModelList } from './gateway-models.mjs';

/** @typedef {import('../ports/model-facts.d.mts').ModelFacts} ModelFacts */
/** @typedef {import('../ports/model-facts.d.mts').ModelFactsEntry} ModelFactsEntry */
/** @typedef {import('../ports/model-facts.d.mts').ModelFactsGatewayCopy} ModelFactsGatewayCopy */
/** @typedef {import('../ports/model-facts.d.mts').ModelFactOrigin} ModelFactOrigin */
/** @typedef {import('../ports/model-facts.d.mts').ModelPriceStep} ModelPriceStep */
/** @typedef {import('./gateway-list.mjs').GatewayFacts} GatewayFacts */
/** @typedef {{ fetchedAt: string; models: Map<string, GatewayFacts> }} GatewayCopy */
/** @typedef {{ origin: ModelFactOrigin; entry: ModelFactsEntry }} FactLayer */

const DEFAULT_REFRESH_MS = 24 * 60 * 60 * 1000;
// A failed refresh is tried again sooner than a good copy expires, so a copy refreshes once the network allows.
const RETRY_MS = 5 * 60 * 1000;
const OPTION_KEYS = new Set(['models', 'source', 'gateway', 'refreshMs', 'fetch']);

const FACT_KEYS = new Set(['contextWindowTokens', 'maxOutputTokens', 'priceStep', 'calibrationFamily', 'ceilingState']);
// 'missing' is the SDK's own label for a model with no window, so an entry that gives a window can't carry it.
const ENTRY_CEILING_STATES = new Set(['verified', 'catalog_only', 'seeded', 'stale', 'inactive']);

/** @param {unknown} step @returns {step is ModelPriceStep} */
const validPriceStep = (step) =>
  isRecord(step) &&
  (step.state === 'threshold' ? tokenCount(step.threshold) : step.state === 'none_published' || step.state === 'unknown');

/** @param {ModelPriceStep} step @returns {ModelPriceStep} */
const copyPriceStep = (step) =>
  step.state === 'threshold' ? { state: 'threshold', threshold: step.threshold } : { state: step.state };

/**
 * @param {Record<string, any>} entry
 * @returns {string | null}
 */
function entryProblem(entry) {
  const { contextWindowTokens, maxOutputTokens, priceStep, calibrationFamily, ceilingState } = entry;
  const unknown = Object.keys(entry).find((key) => !FACT_KEYS.has(key));
  if (unknown !== undefined) return `"${unknown}" is not a model fact`;
  if (contextWindowTokens != null && !tokenCount(contextWindowTokens))
    return 'contextWindowTokens must be a positive whole number of tokens';
  if (maxOutputTokens != null && !tokenCount(maxOutputTokens)) return 'maxOutputTokens must be a positive whole number of tokens';
  if (priceStep != null && !validPriceStep(priceStep))
    return "priceStep must be { state: 'threshold', threshold } with a positive whole number, or { state: 'none_published' } or { state: 'unknown' }";
  if (calibrationFamily != null && (typeof calibrationFamily !== 'string' || calibrationFamily === ''))
    return 'calibrationFamily must be a non-empty string';
  if (ceilingState != null && (!ENTRY_CEILING_STATES.has(ceilingState) || contextWindowTokens == null))
    return "ceilingState must be 'verified', 'catalog_only', 'seeded', 'stale' or 'inactive', given with the contextWindowTokens it labels";
  return null;
}

/**
 * Check facts from the app or its source. Bad facts are the app's bug, so they throw.
 * @param {'App' | 'Source'} owner
 * @param {unknown} entries
 * @param {readonly string[]} [modelIds] Read only these models: a source may answer with its whole catalog.
 * @returns {Map<string, ModelFactsEntry>}
 */
function readEntries(owner, entries, modelIds) {
  if (!isRecord(entries)) throw new TypeError(`${owner} model facts must be an object keyed by model ID`);
  /** @type {Map<string, ModelFactsEntry>} */
  const read = new Map();
  for (const modelId of modelIds ?? Object.keys(entries)) {
    if (!Object.hasOwn(entries, modelId)) continue;
    const entry = entries[modelId];
    const problem = isRecord(entry) ? entryProblem(entry) : 'expected an object of facts';
    if (problem !== null) throw new TypeError(`${owner} facts for "${modelId}": ${problem}`);
    read.set(modelId, { ...entry });
  }
  return read;
}

/**
 * Each fact comes from the first layer that gives it: the app, then its source, then the Gateway.
 * @param {string} modelId
 * @param {readonly FactLayer[]} layers
 * @param {boolean} stale
 * @returns {ModelFacts}
 */
function mergeFacts(modelId, layers, stale) {
  /** @param {keyof ModelFactsEntry} fact */
  const layerWith = (fact) => layers.find(({ entry }) => entry[fact] != null);
  const windowLayer = layerWith('contextWindowTokens');
  const outputLayer = layerWith('maxOutputTokens');
  const stepLayer = layerWith('priceStep');
  const familyLayer = layerWith('calibrationFamily');
  const priceStep = stepLayer?.entry.priceStep;
  /** @type {ModelFacts['ceilingState']} */
  let ceilingState = 'missing';
  if (windowLayer?.origin === 'gateway') ceilingState = stale ? 'stale' : 'catalog_only';
  else if (windowLayer) ceilingState = windowLayer.entry.ceilingState ?? 'verified';
  return {
    modelId,
    ceilingState,
    calibrationFamily: familyLayer?.entry.calibrationFamily ?? null,
    // Only a source can say a model has no price step. With no step from any source, it's unknown, never guessed.
    priceStep: priceStep ? copyPriceStep(priceStep) : { state: 'unknown' },
    contextWindowTokens: windowLayer?.entry.contextWindowTokens ?? null,
    maxOutputTokens: outputLayer?.entry.maxOutputTokens ?? null,
    sources: {
      contextWindowTokens: windowLayer?.origin ?? null,
      maxOutputTokens: outputLayer?.origin ?? null,
      priceStep: stepLayer?.origin ?? null,
      calibrationFamily: familyLayer?.origin ?? null,
    },
  };
}

/**
 * @param {unknown} modelIds
 * @returns {string[]}
 */
function readModelIds(modelIds) {
  const ids = typeof modelIds === 'string' ? [modelIds] : modelIds;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string' && id !== ''))
    throw new TypeError('resolve takes a model ID or a non-empty list of model IDs');
  return [...new Set(ids)];
}

/** @param {readonly (number | null)[]} values */
const smallest = (values) =>
  values.every((value) => value !== null) ? Math.min(.../** @type {number[]} */ (values)) : null;

/**
 * @param {readonly ModelFacts[]} models
 * @returns {ModelPriceStep}
 */
function lowestPriceStep(models) {
  if (models.some(({ priceStep }) => priceStep.state === 'unknown')) return { state: 'unknown' };
  const thresholds = models.flatMap(({ priceStep }) => (priceStep.state === 'threshold' ? [priceStep.threshold] : []));
  return thresholds.length > 0 ? { state: 'threshold', threshold: Math.min(...thresholds) } : { state: 'none_published' };
}

/** @type {GatewayCopy | undefined} */
let shippedCopy;

/**
 * @param {import('../ports/model-facts.d.mts').ModelFactsOptions} [options]
 * @returns {import('../ports/model-facts.d.mts').ModelFactsResolver}
 */
export function createModelFacts(options = {}) {
  const { source, gateway = true, refreshMs = DEFAULT_REFRESH_MS, fetch: fetchList = globalThis.fetch } = options;
  const unknown = Object.keys(options).find((key) => !OPTION_KEYS.has(key));
  if (unknown !== undefined) throw new TypeError(`"${unknown}" is not a model facts option`);
  const appModels = readEntries('App', options.models ?? {});
  if (source !== undefined && typeof source !== 'function') throw new TypeError('source must be an async function');
  if (options.fetch !== undefined && typeof options.fetch !== 'function') throw new TypeError('fetch must be a function');
  if (typeof gateway !== 'boolean') throw new TypeError('gateway must be true or false');
  if (refreshMs !== false && !(Number.isSafeInteger(refreshMs) && refreshMs >= 0))
    throw new TypeError('refreshMs must be a whole number of milliseconds, or false');

  /** @type {GatewayCopy | null} */
  let copy = gateway
    ? (shippedCopy ??= { fetchedAt: gatewayModelList.fetchedAt, models: readGatewayModels(gatewayModelList) })
    : null;
  let stale = false;
  let lastAttempt = -Infinity;
  /** @type {Promise<ModelFactsGatewayCopy> | null} */
  let running = null;

  /**
   * Fetch a new copy. A failed or bad fetch keeps the newest good copy and marks it old.
   * @param {GatewayCopy} kept
   * @returns {Promise<ModelFactsGatewayCopy>}
   */
  async function refreshCopy(kept) {
    lastAttempt = Date.now();
    try {
      const models = readGatewayModels(await fetchGatewayModelList(fetchList));
      kept = copy = { fetchedAt: new Date(lastAttempt).toISOString(), models };
      stale = false;
    } catch {
      stale = true;
    } finally {
      running = null;
    }
    return { fetchedAt: kept.fetchedAt, stale };
  }

  /** @returns {Promise<ModelFactsGatewayCopy | null>} */
  const refresh = () => (copy ? (running ??= refreshCopy(copy)) : Promise.resolve(null));

  return {
    refresh,

    async resolve(modelIds) {
      const ids = readModelIds(modelIds);
      // Start a due refresh but never wait for it: this lookup uses the newest copy already held.
      if (copy && refreshMs !== false) {
        const wait = stale ? Math.min(refreshMs, RETRY_MS) : refreshMs;
        if (Date.now() - Math.max(Date.parse(copy.fetchedAt), lastAttempt) >= wait) void refresh();
      }
      const sourceModels = source ? readEntries('Source', (await source(ids)) ?? {}, ids) : new Map();
      const models = ids.map((id) => {
        /** @type {FactLayer[]} */
        const layers = [];
        const app = appModels.get(id);
        const sourced = sourceModels.get(id);
        const listed = copy?.models.get(id);
        if (app) layers.push({ origin: 'app', entry: app });
        if (sourced) layers.push({ origin: 'source', entry: sourced });
        if (listed) layers.push({ origin: 'gateway', entry: listed });
        return mergeFacts(id, layers, stale);
      });
      const missing = models.filter(({ contextWindowTokens }) => contextWindowTokens === null).map(({ modelId }) => modelId);
      return {
        status: missing.length > 0 ? 'missing' : 'ready',
        models,
        tightest: {
          ceiling: smallest(models.map(({ contextWindowTokens }) => contextWindowTokens)),
          maxOutputTokens: smallest(models.map(({ maxOutputTokens }) => maxOutputTokens)),
          priceStep: lowestPriceStep(models),
        },
        missing,
        gateway: copy && { fetchedAt: copy.fetchedAt, stale },
      };
    },
  };
}

import { createModelFacts } from '@alysium/rosemary';
import { planMemoryBudget, type MemoryBudgetEstimator } from '@alysium/rosemary/core';
import {
  type ModelFactOrigin, type ModelFacts, type ModelFactsResult, type ModelFactsSource,
} from '@alysium/rosemary/models';

// An app's own catalog, asked before the Gateway list.
const catalog: ModelFactsSource = async (modelIds) =>
  Object.fromEntries(
    modelIds
      .filter((modelId) => modelId.startsWith('acme/'))
      .map((modelId) => [modelId, { contextWindowTokens: 32_768, ceilingState: 'catalog_only' as const }])
  );

const modelFacts = createModelFacts({
  models: {
    'acme/private-7b': { maxOutputTokens: 4_096, priceStep: { state: 'none_published' } },
    'anthropic/claude-haiku-5.5': { priceStep: { state: 'threshold', threshold: 100_001 } },
  },
  source: catalog,
  refreshMs: 6 * 60 * 60 * 1000,
});

export async function planPrimaryWithFallback(estimator: MemoryBudgetEstimator<string>, requiredInput: string) {
  const facts: ModelFactsResult = await modelFacts.resolve(['anthropic/claude-haiku-5.5', 'acme/private-7b']);
  if (facts.status === 'missing') return facts.missing;
  const primary: ModelFacts = facts.models[0];
  const origin: ModelFactOrigin | null = primary.sources.contextWindowTokens;
  console.log(origin, primary.contextWindowTokens, facts.tightest.maxOutputTokens, facts.gateway?.fetchedAt, facts.gateway?.stale);
  // The facts plug straight in. Text factors stay with the estimator.
  return planMemoryBudget(
    {
      tightest: { ...facts.tightest, textFactors: { prose: 1.2, structured: 1.4, code: 1.3 } },
      models: facts.models,
      conservativeFallbackCeiling: null,
      requiredInput,
      outputReserve: 4_096,
      toolResultReserve: 1_024,
    },
    estimator
  );
}

export function refreshAfterResponse(waitUntil: (work: Promise<unknown>) => void) {
  waitUntil(modelFacts.refresh());
}

// @ts-expect-error A window is a number of tokens, not text.
createModelFacts({ models: { 'acme/model': { contextWindowTokens: '32768' } } });
// @ts-expect-error The Gateway list is either on or off.
createModelFacts({ gateway: 'sometimes' });
// @ts-expect-error Turn automatic refreshes off with false, not null.
createModelFacts({ refreshMs: null });
// @ts-expect-error 'missing' is the SDK's own label for a model with no window.
createModelFacts({ models: { 'acme/model': { contextWindowTokens: 8_192, ceilingState: 'missing' } } });

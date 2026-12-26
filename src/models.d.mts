import type { ModelFactsOptions, ModelFactsResolver } from './ports/model-facts.d.mts';

export type * from './ports/model-facts.d.mts';

export declare function createModelFacts(options?: ModelFactsOptions): ModelFactsResolver;

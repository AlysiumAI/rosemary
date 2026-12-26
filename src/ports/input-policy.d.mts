import type { MemoryMessage } from './memory.d.mts';
import type { ModelPriceStep } from './model-facts.d.mts';

/** Host snapshot for the active route. Change version whenever the model or its serving facts change. */
export interface MemoryInputRoute {
  readonly modelId: string;
  readonly routeId: string;
  readonly version: string;
  readonly contextWindowTokens: number;
  readonly priceVersion: string;
  /** The threshold is the first higher-priced token. */
  readonly priceStep: ModelPriceStep;
}

/** Disjoint input components. Report an observed zero explicitly. */
export interface MemoryInputCount {
  readonly kind: 'exact' | 'upper_bound';
  readonly uncachedTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

export interface MemoryInputCandidate {
  readonly route: MemoryInputRoute;
  readonly instructions?: string;
  readonly messages: readonly MemoryMessage[];
  /** The search definition as JSON, before host/provider conversion. */
  readonly searchTool?: string;
  /** Reply space reserved for planning. Zero means the app omitted the reserve. */
  readonly maxOutputTokens: number;
}

/** Strict planning for one model call. Count all additions by the host in countInput as well. */
export type MemoryInputPolicy = {
  readonly route: MemoryInputRoute;
  /** A local, repeatable counter. Called again for every changed candidate. */
  readonly countInput: (candidate: MemoryInputCandidate) => MemoryInputCount | PromiseLike<MemoryInputCount>;
} & (
  | { readonly maxInputTokens: number; readonly baseTierOnly?: boolean }
  | { readonly maxInputTokens?: number; readonly baseTierOnly: true }
);

export type MemoryInputFailure = 'invalid_input_policy' | 'route_unavailable' | 'price_unavailable' | 'input_count_unavailable';

/** Sizes for the planned input only. Never authorizes a transport attempt. */
export interface MemoryInputPlan {
  readonly maxInputTokens: number;
  /** The smaller model and route window before reserving the final output. */
  readonly contextWindowTokens: number;
  readonly modelInputTokens: number;
  readonly callerInputTokens: number | null;
  readonly baseTierInputTokens: number | null;
  readonly estimatedInputTokens: number;
  readonly verifiedInputTokens: number | null;
  readonly count: MemoryInputCount | null;
  readonly omitted: {
    /** Original messages absent from the raw suffix, including those covered by a record. */
    readonly historyMessages: number;
    readonly checkpoint: boolean;
    readonly originalWording: boolean;
    readonly retrievedEvidence: boolean;
  };
}

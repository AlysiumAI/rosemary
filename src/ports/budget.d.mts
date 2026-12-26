/** The host's tightest serving-set ceiling and largest factor for each text kind. */
export interface MemoryBudgetLimits {
  readonly ceiling: number | null;
  readonly textFactors: MemoryBudgetTextFactors | null;
}

export type MemoryBudgetTextFactors = Readonly<Record<'prose' | 'structured' | 'code', number>>;

export interface MemoryBudgetModel {
  readonly modelId: string;
  readonly ceilingState: 'verified' | 'catalog_only' | 'seeded' | 'stale' | 'missing' | 'inactive';
  readonly calibrationFamily: string | null;
  readonly priceStep:
    | { readonly state: 'threshold'; readonly threshold: number }
    | { readonly state: 'unknown' | 'none_published' };
}

export interface MemoryBudgetRequest<Input> {
  /** The host resolves these bounds across the same model set described below. */
  readonly tightest: MemoryBudgetLimits;
  /** The selected primary and every reachable backup, or a conservative superset. */
  readonly models: readonly MemoryBudgetModel[];
  readonly conservativeFallbackCeiling: number | null;
  readonly requiredInput: Input;
  readonly outputReserve: number;
  readonly toolResultReserve: number;
  /**
   * Tokens kept for same-chat search: the `search_conversation` definition, the room for its results and its control
   * replies (see `SEARCH_TOOL_DEFINITION`, `SEARCH_CONTROL_BYTES` in `@alysium/rosemary/recall`). Defaults to 0.
   */
  readonly searchReserve?: number;
}

export interface MemoryBudgetEstimationBasis {
  readonly models: readonly MemoryBudgetModel[];
  readonly textFactors: MemoryBudgetTextFactors;
}

export interface MemoryBudgetEstimator<Input> {
  readonly version: string;
  /**
   * Estimate the whole input with framing, the fixed margin and the largest
   * modality bounds across the serving set. Keep future tool results and answer output separate.
   */
  estimateInput(
    input: Input,
    basis: MemoryBudgetEstimationBasis
  ): { readonly estimate: number | null; readonly estimatorVersion: string };
}

export interface MemoryBudgetBasis extends MemoryBudgetEstimationBasis {
  readonly ceiling: number;
  readonly outputReserve: number;
  readonly toolResultReserve: number;
  /** The lowest known or conservative threshold. Null means every model has reviewed no-step pricing. */
  readonly priceStepThreshold: number | null;
  readonly priceStepCapApplied: boolean;
}

interface ResolvedMemoryBudget {
  readonly certainty: 'estimated';
  readonly estimatorVersion: string;
  readonly basis: MemoryBudgetBasis;
  readonly requiredInputTokens: number;
  readonly maxInputTokens: number;
}

export type MemoryBudgetPlan =
  | (ResolvedMemoryBudget & {
      readonly status: 'ready';
      /** Remaining input capacity. Re-estimate the whole request when adding history. */
      readonly remainingHistoryTokens: number;
    })
  | (ResolvedMemoryBudget & {
      readonly status: 'refused';
      readonly reason: 'required_input_overflow';
    })
  | {
      readonly status: 'refused';
      readonly reason: 'budget_unavailable';
      readonly certainty: 'unavailable';
      readonly estimatorVersion: string;
    };

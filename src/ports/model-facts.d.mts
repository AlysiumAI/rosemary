import type { MemoryBudgetModel } from './budget.d.mts';

export type ModelPriceStep = MemoryBudgetModel['priceStep'];
export type ModelCeilingState = MemoryBudgetModel['ceilingState'];

/** Facts an app or its source gives for one model. Leave a fact out to take it from the next source. */
export interface ModelFactsEntry {
  /** The model's whole window in tokens, input and output together. */
  readonly contextWindowTokens?: number;
  /** The most tokens the model writes in one answer. */
  readonly maxOutputTokens?: number;
  /**
   * Where a higher input price starts, in the shape `planMemoryBudget` takes. When no source gives one, the
   * step is `{ state: 'unknown' }`; give `{ state: 'none_published' }` for a model you know has none.
   */
  readonly priceStep?: ModelPriceStep;
  /** Your estimator's text-factor family for this model. The SDK never invents one. */
  readonly calibrationFamily?: string;
  /**
   * How far to trust this entry's `contextWindowTokens`, which it needs. Defaults to `'verified'`.
   * `'missing'` is left to the SDK, for a model no source gives a window.
   */
  readonly ceilingState?: Exclude<ModelCeilingState, 'missing'>;
}

/** The app's own facts, asked before the Gateway list. Return entries for the IDs it knows. */
export type ModelFactsSource = (
  modelIds: readonly string[]
) => Promise<Readonly<Record<string, ModelFactsEntry>> | null | undefined>;

export interface ModelFactsFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

export type ModelFactsFetch = (
  url: string,
  init: { readonly signal: AbortSignal }
) => Promise<ModelFactsFetchResponse>;

export interface ModelFactsOptions {
  /** Models to add and facts to override. These win over every source. */
  readonly models?: Readonly<Record<string, ModelFactsEntry>>;
  /** The app's own source, asked before the Gateway list. */
  readonly source?: ModelFactsSource;
  /** Use the AI Gateway's model list after the app's facts. Default `true`; `false` leaves only yours. */
  readonly gateway?: boolean;
  /**
   * How long a Gateway copy serves before the next lookup refreshes it in the background.
   * Default 24 hours. After a failed refresh, the next lookup tries again after 5 minutes,
   * or `refreshMs` if that's shorter. `false` never refreshes on its own; `refresh()` still does.
   */
  readonly refreshMs?: number | false;
  /** Fetches the Gateway list. Defaults to the global `fetch`. */
  readonly fetch?: ModelFactsFetch;
}

export type ModelFactOrigin = 'app' | 'source' | 'gateway';

/** One model's facts. Every entry is a `planMemoryBudget` model as it stands. */
export interface ModelFacts extends MemoryBudgetModel {
  /** Null when no source gives a usable window: the model is missing. */
  readonly contextWindowTokens: number | null;
  /** Null when no source gives a usable output limit. The Gateway lists some as 0, which isn't one. */
  readonly maxOutputTokens: number | null;
  /** Where each fact came from, or null when no source gave a usable value. */
  readonly sources: {
    readonly contextWindowTokens: ModelFactOrigin | null;
    readonly maxOutputTokens: ModelFactOrigin | null;
    readonly priceStep: ModelFactOrigin | null;
    readonly calibrationFamily: ModelFactOrigin | null;
  };
}

export interface ModelFactsGatewayCopy {
  /** When this copy of the list was fetched from the Gateway (ISO 8601). */
  readonly fetchedAt: string;
  /** True after a refresh failed: this is the newest good copy, but it's old. */
  readonly stale: boolean;
}

export interface ModelFactsResult {
  /** `'missing'` when a requested model has no known window; `planMemoryBudget` then refuses. */
  readonly status: 'ready' | 'missing';
  /** One entry per requested model, primary first. Pass them as `planMemoryBudget`'s `models`. */
  readonly models: readonly ModelFacts[];
  /**
   * The tightest facts across the models: the smallest window and output limit, and the lowest price step.
   * Add your estimator's `textFactors` to use it as `planMemoryBudget`'s `tightest`.
   */
  readonly tightest: {
    readonly ceiling: number | null;
    readonly maxOutputTokens: number | null;
    readonly priceStep: ModelPriceStep;
  };
  /** Requested models that no source knows. */
  readonly missing: readonly string[];
  /** The Gateway copy these facts used, or null when the Gateway list is off. */
  readonly gateway: ModelFactsGatewayCopy | null;
}

/**
 * Facts for model names. Create one and reuse it: each new one starts from the copy shipped in the
 * package, so one per request would fetch the Gateway list on every request once that copy is a day old.
 */
export interface ModelFactsResolver {
  /** Look up a model, or a primary model and its fallbacks. Never waits on a Gateway refresh. */
  resolve(modelIds: string | readonly string[]): Promise<ModelFactsResult>;
  /** Refresh the Gateway copy now. Never rejects; null when the Gateway list is off. */
  refresh(): Promise<ModelFactsGatewayCopy | null>;
}

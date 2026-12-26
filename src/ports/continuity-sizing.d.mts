import type { ContinuityFoldPlan, ContinuityFoldUnit } from './continuity-record.d.mts';

/** Text subset of the token estimator's input, including rendered writer framing. */
export interface ContinuityTokenPart {
  readonly kind: 'prose' | 'structured' | 'code';
  readonly text: string;
}

/** Structural subset of the token estimator's estimate. The host supplies its estimator and calibration. */
export interface ContinuityTokenEstimate {
  readonly estimate: number | null;
  readonly quality: 'measured' | 'calibrated' | 'conservative_bound' | 'unavailable';
  readonly family: string | null;
  readonly estimatorVersion: string;
  readonly marginApplied: number | null;
}

export type ContinuityTokenEstimator = (
  parts: readonly ContinuityTokenPart[],
  modelId: string
) => ContinuityTokenEstimate;

export interface ContinuityCalibrationRequest {
  readonly modelId: string;
  readonly contextWindowTokens: number;
  /** Host's total reserve outside the prepared writer input for this attempt class. */
  readonly reservedOutputTokens: number;
  /** Host's evidence ID for the selected calibration, retained with each candidate. */
  readonly calibrationId: string;
  /**
   * The record's size cap in characters. The record cap, writer budget, soft cap and two condense targets are 100%,
   * 90%, 125%, 80% and 65% of it; one rewrite's 64,000-character read stays. Default 12,000.
   */
  readonly recordCharacters?: number;
  /**
   * Accepts an estimator whose counts only bound the real ones from above (`quality: 'conservative_bound'`), such as the
   * front door's `utf8-bytes-div2-v1`, which names its own family and applies no margin. It must report both, as a
   * calibrated one does. Default false: it's refused as `unknown_model`.
   */
  readonly conservativeBound?: boolean;
}

export interface ContinuitySizing {
  readonly modelId: string;
  readonly estimatorVersion: string;
  readonly calibrationId: string;
  readonly family: string;
  readonly marginApplied: number;
  readonly recordCapTokens: number;
  readonly writerBudgetTokens: number;
  readonly softCapTokens: number;
  readonly firstCondenseTargetTokens: number;
  readonly secondCondenseTargetTokens: number;
  readonly firstFoldInputTokens: number;
  /** The writer budget and condense targets in characters: the ceilings the writer's input gives the model. */
  readonly writerBudgetCharacters: number;
  readonly firstCondenseTargetCharacters: number;
  readonly secondCondenseTargetCharacters: number;
}

export type ContinuitySizingRefusal =
  | 'invalid_configuration'
  | 'unknown_model'
  | 'estimate_unavailable'
  | 'calibration_changed'
  | 'invalid_thresholds';

export type ContinuitySizingRefused = {
  readonly status: 'refused';
  readonly reason: ContinuitySizingRefusal;
};

export type ContinuityMeasurement =
  | { readonly status: 'estimated'; readonly tokens: number }
  | ContinuitySizingRefused;

export type ContinuityRecordSize =
  | {
      readonly status: 'fits' | 'over_soft_cap';
      readonly tokens: number;
      readonly sizing: ContinuitySizing;
    }
  | ContinuitySizingRefused;

export interface ContinuitySizer {
  readonly status: 'ready';
  readonly sizing: ContinuitySizing;
  estimate(parts: readonly ContinuityTokenPart[]): ContinuityMeasurement;
  checkRecord(parts: readonly ContinuityTokenPart[]): ContinuityRecordSize;
}

export type ContinuitySizerResult = ContinuitySizer | ContinuitySizingRefused;

export type RenderContinuityFold = (
  units: readonly ContinuityFoldUnit[]
) => readonly ContinuityTokenPart[];

export type SizedContinuityFoldPlan =
  | Extract<ContinuityFoldPlan, { readonly status: 'planned' }>
  | {
      readonly status: 'refused';
      readonly reason: 'unit_over_budget';
      /** The fold input limit, in the writer's tokens, that one unit exceeded. */
      readonly maxInputTokens: number;
    }
  | ContinuitySizingRefused;

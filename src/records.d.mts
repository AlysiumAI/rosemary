import type {
  ContinuityFoldInput,
  ContinuityFoldPlan,
  ContinuityFoldUnit,
  ContinuityRecordResult,
  ContinuitySnapshot,
  ContinuitySnapshotResult,
} from './ports/continuity-record.d.mts';
import type {
  ContinuityCalibrationRequest,
  ContinuitySizer,
  ContinuitySizerResult,
  ContinuityTokenEstimator,
  RenderContinuityFold,
  SizedContinuityFoldPlan,
} from './ports/continuity-sizing.d.mts';
import type { ContinuityWriterPorts, ContinuityWriterRequest, ContinuityWriterResult } from './ports/continuity-writer.d.mts';

export type * from './ports/continuity-record.d.mts';
export type * from './ports/continuity-sizing.d.mts';
export type * from './ports/continuity-writer.d.mts';

export declare const CONTINUITY_RECORD_SCHEMA_VERSION: 'continuity-record-v1';
export declare function prepareContinuitySnapshot(input: ContinuityFoldInput): ContinuitySnapshotResult;
export declare function planContinuityFolds(
  snapshot: ContinuitySnapshot,
  fits: (units: readonly ContinuityFoldUnit[]) => boolean
): ContinuityFoldPlan;
export declare function validateContinuityRecord(candidate: unknown, snapshot: ContinuitySnapshot): ContinuityRecordResult;
export declare function createContinuitySizer(
  request: ContinuityCalibrationRequest,
  estimateTokens: ContinuityTokenEstimator
): ContinuitySizerResult;
export declare function planSizedContinuityFolds(
  snapshot: ContinuitySnapshot,
  sizer: ContinuitySizer,
  renderInput: RenderContinuityFold
): SizedContinuityFoldPlan;
export declare function writeContinuityRecord(
  request: ContinuityWriterRequest,
  ports: ContinuityWriterPorts
): Promise<ContinuityWriterResult>;

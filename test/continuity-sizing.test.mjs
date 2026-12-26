import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createContinuitySizer, planSizedContinuityFolds, prepareContinuitySnapshot,
} from '@alysium/rosemary/records';

/** @typedef {import('@alysium/rosemary/records').ContinuityCalibrationRequest} CalibrationRequest */
/** @typedef {import('@alysium/rosemary/records').ContinuityTokenEstimator} TokenEstimator */

const modelA = 'fixture/reference';
const modelB = 'fixture/another-writer';
const version = 'chat-token-estimate-v1';
const evidence = 'synthetic-sizing-r1';

const modelABounds = new Map([
  [12_000, 4_350],
  [10_800, 3_915],
  [15_000, 5_438],
  [9_600, 3_480],
  [7_800, 2_828],
  [64_000, 23_200],
]);

const modelBBounds = new Map([
  [12_000, 3_600],
  [10_800, 3_240],
  [15_000, 4_500],
  [9_600, 2_880],
  [7_800, 2_340],
  [64_000, 19_200],
]);

/** @type {TokenEstimator} */
const estimate = (parts, modelId) => {
  const bounds = modelId === modelA ? modelABounds : modelId === modelB ? modelBBounds : null;
  return {
    estimate: parts.reduce(
      (total, part) => total + (bounds?.get(part.text.length) ?? part.text.length),
      0
    ),
    quality: bounds ? 'calibrated' : 'conservative_bound',
    family: bounds ? modelId : null,
    estimatorVersion: version,
    marginApplied: 1,
  };
};

/** @param {Partial<CalibrationRequest>} [other] */
function input(other) {
  return {
    modelId: modelA,
    contextWindowTokens: 100_000,
    reservedOutputTokens: 16_000,
    calibrationId: evidence,
    ...other,
  };
}

/** @param {number[]} tokens */
function snapshot(tokens) {
  const prepared = prepareContinuitySnapshot({
    conversationId: 'fixture',
    fromSequence: 1,
    throughSequence: tokens.length,
    rows: tokens.map((count, index) => ({
      conversationId: 'fixture',
      id: 'fixture-' + index,
      sequence: index + 1,
      role: 'user',
      visible: true,
      authorized: true,
      lineage: { version: 1, state: 'closed', reason: 'empty_output' },
      parts: [{ kind: 'text', text: 'x'.repeat(count), provenance: 'authored' }],
    })),
  });
  assert.ok(prepared.status === 'prepared');
  return prepared.snapshot;
}

test('should derive each threshold in the effective writer model’s tokens', () => {
  /** @type {number[]} */
  const references = [];
  const first = createContinuitySizer(input(), (parts, modelId) => {
    assert.equal(modelId, modelA);
    references.push(...parts.map((part) => part.text.length));
    assert.ok(parts.every(({ kind }) => kind === 'prose'));
    return estimate(parts, modelId);
  });
  assert.ok(first.status === 'ready');
  assert.deepEqual(first.sizing, {
    modelId: modelA,
    estimatorVersion: version,
    calibrationId: evidence,
    family: modelA,
    marginApplied: 1,
    recordCapTokens: 4_350,
    writerBudgetTokens: 3_915,
    softCapTokens: 5_438,
    firstCondenseTargetTokens: 3_480,
    secondCondenseTargetTokens: 2_828,
    firstFoldInputTokens: 23_200,
    // The ceilings the writer's input gives the model, in characters (90%, 80% and 65% of the 12,000-character record).
    writerBudgetCharacters: 10_800,
    firstCondenseTargetCharacters: 9_600,
    secondCondenseTargetCharacters: 7_800,
  });
  assert.deepEqual(
    references.sort((a, b) => a - b),
    [7_800, 9_600, 10_800, 12_000, 15_000, 64_000]
  );

  const second = createContinuitySizer(input({ modelId: modelB }), estimate);
  assert.ok(second.status === 'ready');
  assert.equal(second.sizing.recordCapTokens, 3_600);
  assert.equal(second.sizing.softCapTokens, 4_500);
  assert.equal(second.sizing.firstFoldInputTokens, 19_200);
});

test('should keep typical and maximum late-fold records at the measured soft-cap boundary', () => {
  const sizer = createContinuitySizer(input(), estimate);
  assert.ok(sizer.status === 'ready');

  for (const count of [4_150, 4_890, 5_438]) {
    assert.deepEqual(sizer.checkRecord([{ kind: 'structured', text: 'r'.repeat(count) }]), {
      status: 'fits',
      tokens: count,
      sizing: sizer.sizing,
    });
  }
  assert.deepEqual(sizer.checkRecord([{ kind: 'structured', text: 'r'.repeat(5_439) }]), {
    status: 'over_soft_cap',
    tokens: 5_439,
    sizing: sizer.sizing,
  });
});

test('should partition only whole turns and include host framing and reserved output in the bound', () => {
  const sizer = createContinuitySizer(input({ contextWindowTokens: 17_000 }), estimate);
  assert.ok(sizer.status === 'ready');
  assert.equal(sizer.sizing.firstFoldInputTokens, 1_000);
  const sources = snapshot([499, 499, 501]);

  const planned = planSizedContinuityFolds(sources, sizer, (units) => [
    { kind: 'structured', text: '::' },
    ...units.map((unit) => {
      assert.ok(unit.kind === 'unanswered');
      return { kind: /** @type {const} */ ('prose'), text: unit.question.text };
    }),
  ]);
  assert.deepEqual(planned, {
    status: 'planned',
    folds: [sources.units.slice(0, 2), sources.units.slice(2)],
  });
  assert.deepEqual(
    planSizedContinuityFolds(sources, sizer, () => [{ kind: 'prose', text: 'x'.repeat(1_001) }]),
    { status: 'refused', reason: 'unit_over_budget', maxInputTokens: 1_000 }
  );
});

test('should refuse an unknown writer despite a conservative estimator bound', () => {
  assert.deepEqual(createContinuitySizer(input({ modelId: 'fixture/unmapped' }), estimate), {
    status: 'refused',
    reason: 'unknown_model',
  });
});

/** @type {TokenEstimator} One token per character. */
const perCharacter = (parts) => ({
  estimate: parts.reduce((total, part) => total + part.text.length, 0),
  quality: 'calibrated',
  family: 'fixture-family',
  estimatorVersion: version,
  marginApplied: 1,
});

test('should scale the five record sizes from recordCharacters and keep the 64,000-character read', () => {
  const sizer = createContinuitySizer(input({ recordCharacters: 25_600 }), perCharacter);
  assert.ok(sizer.status === 'ready');
  const { recordCapTokens, writerBudgetTokens, softCapTokens, firstCondenseTargetTokens, secondCondenseTargetTokens, firstFoldInputTokens } =
    sizer.sizing;
  // 100%, 90%, 125%, 80% and 65% of 25,600 characters, and the read as it was.
  assert.deepEqual(
    [recordCapTokens, writerBudgetTokens, softCapTokens, firstCondenseTargetTokens, secondCondenseTargetTokens, firstFoldInputTokens],
    [25_600, 23_040, 32_000, 20_480, 16_640, 64_000]
  );
  assert.deepEqual(
    [sizer.sizing.writerBudgetCharacters, sizer.sizing.firstCondenseTargetCharacters, sizer.sizing.secondCondenseTargetCharacters],
    [23_040, 20_480, 16_640]
  );
  // Without the setting, today's sizes.
  const standard = createContinuitySizer(input(), perCharacter);
  assert.ok(standard.status === 'ready');
  assert.deepEqual([standard.sizing.recordCapTokens, standard.sizing.softCapTokens], [12_000, 15_000]);

  for (const recordCharacters of [0, -1, 1.5, Number.NaN]) {
    assert.deepEqual(createContinuitySizer(input({ recordCharacters }), perCharacter), {
      status: 'refused',
      reason: 'invalid_configuration',
    });
  }
});

test('should size with a conservative bound only when the caller accepts one', () => {
  /** @type {TokenEstimator} An upper bound for any model, never a calibration. */
  const bound = (parts, modelId) => ({ ...perCharacter(parts, modelId), quality: 'conservative_bound', family: 'utf8-bytes', marginApplied: 1 });
  assert.deepEqual(createContinuitySizer(input(), bound), { status: 'refused', reason: 'unknown_model' });

  const sizer = createContinuitySizer(input({ conservativeBound: true }), bound);
  assert.ok(sizer.status === 'ready');
  assert.deepEqual([sizer.sizing.family, sizer.sizing.marginApplied, sizer.sizing.recordCapTokens], ['utf8-bytes', 1, 12_000]);
  assert.deepEqual(sizer.checkRecord([{ kind: 'structured', text: 'r'.repeat(15_001) }]), {
    status: 'over_soft_cap',
    tokens: 15_001,
    sizing: sizer.sizing,
  });

  // It still needs a family and a margin. A calibrated estimator sizes as before, and one that changes its quality midway
  // is refused.
  assert.deepEqual(createContinuitySizer(input({ conservativeBound: true }), (parts, modelId) => ({ ...bound(parts, modelId), family: null })),
    { status: 'refused', reason: 'estimate_unavailable' });
  const calibrated = createContinuitySizer(input({ conservativeBound: true }), perCharacter);
  assert.ok(calibrated.status === 'ready' && calibrated.sizing.family === 'fixture-family');
  const switching = createContinuitySizer(input({ conservativeBound: true }), (parts, modelId) =>
    parts[0].text.length === 12_000 ? bound(parts, modelId) : perCharacter(parts, modelId));
  assert.deepEqual(switching, { status: 'refused', reason: 'estimate_unavailable' });
});

test('should refuse invalid configuration or a missing, inconsistent or failed estimate', () => {
  assert.deepEqual(createContinuitySizer(input({ contextWindowTokens: 16_000 }), estimate), {
    status: 'refused',
    reason: 'invalid_configuration',
  });
  assert.deepEqual(
    createContinuitySizer(input(), (parts, model) => ({
      ...estimate(parts, model),
      estimate: null,
      quality: 'unavailable',
    })),
    { status: 'refused', reason: 'estimate_unavailable' }
  );
  assert.deepEqual(
    createContinuitySizer(input(), (parts, model) => ({
      ...estimate(parts, model),
      estimatorVersion: parts[0].text.length === 12_000 ? version : 'another-version',
    })),
    { status: 'refused', reason: 'calibration_changed' }
  );
  assert.deepEqual(
    createContinuitySizer(input(), (parts, model) => ({
      ...estimate(parts, model),
      estimate: parts[0].text.length === 7_800 ? 99_999 : estimate(parts, model).estimate,
    })),
    { status: 'refused', reason: 'invalid_thresholds' }
  );

  const sizer = createContinuitySizer(input(), (parts, model) => {
    if (parts[0].kind === 'structured') throw new Error('fixture estimator failed');
    return estimate(parts, model);
  });
  assert.ok(sizer.status === 'ready');
  assert.deepEqual(sizer.checkRecord([{ kind: 'structured', text: 'record' }]), {
    status: 'refused',
    reason: 'estimate_unavailable',
  });
  assert.deepEqual(
    planSizedContinuityFolds(snapshot([1]), sizer, () => [{ kind: 'structured', text: 'frame' }]),
    { status: 'refused', reason: 'estimate_unavailable' }
  );
});

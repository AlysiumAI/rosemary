import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planMemoryBudget, planMemoryTurn } from '@alysium/rosemary/core';

const groups = Array.from({ length: 100 }, (_, index) => ({
  sequence: index + 1, user: `Question ${index + 1}`, assistant: `Answer ${index + 1}`,
}));
// Each group stands for 10,000 tokens and a record for 5,000, so thresholds use real sizes.
/** @type {import('@alysium/rosemary/core').MemoryTurnPorts} */
const ports = {
  estimator: {
    version: 'window-fixture-v1',
    estimateInputTokens: ({ history, checkpoint }) => 1_000 + history.length * 10_000 + (checkpoint ? 5_000 : 0),
  },
  checkpoints: { load: async () => ({ status: 'missing' }) },
};
/** @type {import('@alysium/rosemary/core').MemoryTurnPorts} */
const afterCheckpoint = {
  ...ports,
  checkpoints: { load: async () => ({ status: 'ready', checkpoint: { id: 'through-10', coveredThrough: 10, record: 'Groups 1 to 10' } }) },
};
// A 1M-token model whose whole input limit the host makes available.
/** @type {import('@alysium/rosemary/core').MemoryTurn} */
const turn = {
  conversationId: 'window', modelId: 'fixture/answer', mode: 'compaction', requiredInput: 'Current question',
  maxInputTokens: 1_000_000, history: groups.slice(0, 25),
};

test('compaction is due at 80% of the hard limit by default, and an agent soft target can bring it earlier', async () => {
  const standard = await planMemoryTurn({ ...turn, history: groups.slice(0, 80) }, ports);
  assert.ok(standard.status === 'ready');
  assert.deepEqual(standard.compactionWindow, {
    target: null, percentOfLimit: 80, hardLimitTokens: 1_000_000, hardLimitSetBy: 'host_budget',
    thresholdTokens: 800_000, setBy: 'percent', raisedFrom: null, estimatedConversationTokens: 801_000, due: true,
  });
  const before = await planMemoryTurn({ ...turn, history: groups.slice(0, 79) }, ports);
  assert.ok(before.status === 'ready' && before.compactionWindow?.due === false);
  const at400k = await planMemoryTurn({ ...turn, history: groups.slice(0, 50), compactionWindow: 400_000 }, ports);
  assert.ok(at400k.status === 'ready');
  assert.deepEqual(at400k.compactionWindow, {
    target: 400_000, percentOfLimit: 80, hardLimitTokens: 1_000_000, hardLimitSetBy: 'host_budget',
    thresholdTokens: 400_000, setBy: 'target', raisedFrom: null, estimatedConversationTokens: 501_000, due: true,
  });
  assert.deepEqual([at400k.selection.state, at400k.history.length], ['intact', 50], 'a soft target never limits what is sent');
  const reached = await planMemoryTurn({ ...turn, history: groups.slice(0, 40), compactionWindow: 401_000 }, ports);
  const below = await planMemoryTurn({ ...turn, history: groups.slice(0, 40), compactionWindow: 401_001 }, ports);
  assert.ok(reached.status === 'ready' && below.status === 'ready');
  assert.deepEqual([reached.compactionWindow?.due, below.compactionWindow?.due], [true, false]);
});

test("a host's cost cap below the model's limit wins and is reported, so a 100K cap brings compaction due at 80K", async () => {
  const budget = planMemoryBudget({
    tightest: { ceiling: 1_040_000, textFactors: { prose: 1, structured: 1, code: 1 } },
    models: [{ modelId: 'fixture/answer', ceilingState: 'verified', calibrationFamily: null, priceStep: { state: 'threshold', threshold: 100_001 } }],
    conservativeFallbackCeiling: null, requiredInput: 'Current question', outputReserve: 32_000, toolResultReserve: 8_000,
  }, { version: 'budget-fixture-v1', estimateInput: () => ({ estimate: 1_000, estimatorVersion: 'budget-fixture-v1' }) });
  assert.ok(budget.status === 'ready' && budget.maxInputTokens === 100_000);
  const plan = await planMemoryTurn({
    ...turn, maxInputTokens: budget.maxInputTokens, modelMaxInputTokens: 1_000_000, history: groups.slice(0, 8), compactionWindow: 400_000,
  }, ports);
  assert.ok(plan.status === 'ready');
  assert.deepEqual(plan.compactionWindow, {
    target: 400_000, percentOfLimit: 80, hardLimitTokens: 100_000, hardLimitSetBy: 'host_budget',
    thresholdTokens: 80_000, setBy: 'percent', raisedFrom: null, estimatedConversationTokens: 81_000, due: true,
  });
});

test("a model limit below the host budget is the hard limit the plan never crosses", async () => {
  const plan = await planMemoryTurn({ ...turn, modelMaxInputTokens: 200_000 }, ports);
  assert.ok(plan.status === 'ready');
  assert.deepEqual(plan.selection, { state: 'budget_limited', included: 19, omitted: 6 });
  assert.equal(plan.estimatedInputTokens, 191_000);
  assert.deepEqual(plan.compactionWindow, {
    target: null, percentOfLimit: 80, hardLimitTokens: 200_000, hardLimitSetBy: 'model_limit',
    thresholdTokens: 160_000, setBy: 'percent', raisedFrom: null, estimatedConversationTokens: 251_000, due: true,
  });
  const overflow = await planMemoryTurn({ ...turn, modelMaxInputTokens: 999 }, ports);
  assert.deepEqual(overflow, { status: 'refused', reason: 'required_input_overflow', estimatorVersion: 'window-fixture-v1' });
  // The record and the 4 most recent messages need 26,000 tokens, which only the model's limit refuses.
  const overRecord = await planMemoryTurn({
    ...turn, modelMaxInputTokens: 25_000, checkpointId: 'through-10', recentMessageLimit: 4,
  }, afterCheckpoint);
  assert.ok(overRecord.status === 'ready' && overRecord.mode === 'fallback' && overRecord.fallbackReason === 'checkpoint_over_budget');
  assert.deepEqual([overRecord.selection, overRecord.estimatedInputTokens], [{ state: 'policy_limited', included: 2, omitted: 23 }, 21_000]);
});

test('at 100% compaction waits for the hard limit itself, and the report says there is no room left', async () => {
  const full = await planMemoryTurn({ ...turn, maxInputTokens: 200_000, compactionPercentOfLimit: 100 }, ports);
  assert.ok(full.status === 'ready');
  assert.equal(full.selection.state, 'budget_limited');
  assert.deepEqual(full.compactionWindow, {
    target: null, percentOfLimit: 100, hardLimitTokens: 200_000, hardLimitSetBy: 'host_budget',
    thresholdTokens: 200_000, setBy: 'hard_limit', raisedFrom: null, estimatedConversationTokens: 251_000, due: true,
  });
  const half = await planMemoryTurn({ ...turn, compactionPercentOfLimit: 50 }, ports);
  assert.ok(half.status === 'ready');
  assert.deepEqual([half.compactionWindow?.thresholdTokens, half.compactionWindow?.setBy, half.compactionWindow?.due], [500_000, 'percent', false]);
});

test('the percentage goes as low as 1% of the hard limit, and an explicit 80 plans exactly as the default', async () => {
  const lowest = await planMemoryTurn({ ...turn, compactionPercentOfLimit: 1 }, ports);
  assert.ok(lowest.status === 'ready');
  assert.deepEqual(lowest.compactionWindow, {
    target: null, percentOfLimit: 1, hardLimitTokens: 1_000_000, hardLimitSetBy: 'host_budget',
    thresholdTokens: 10_000, setBy: 'percent', raisedFrom: null, estimatedConversationTokens: 251_000, due: true,
  });
  assert.deepEqual(await planMemoryTurn({ ...turn, compactionPercentOfLimit: 80 }, ports), await planMemoryTurn(turn, ports));
});

test('after a checkpoint the window counts its record and every newer message, whatever the recent cap sends', async () => {
  const plan = await planMemoryTurn({
    ...turn, checkpointId: 'through-10', recentMessageLimit: 4, compactionWindow: 150_000,
  }, afterCheckpoint);
  assert.ok(plan.status === 'ready' && plan.mode === 'compaction');
  assert.deepEqual(plan.history.map((group) => group.sequence), [24, 25]);
  assert.equal(plan.estimatedInputTokens, 26_000);
  assert.deepEqual(plan.compactionWindow, {
    target: 150_000, percentOfLimit: 80, hardLimitTokens: 1_000_000, hardLimitSetBy: 'host_budget',
    thresholdTokens: 150_000, setBy: 'target', raisedFrom: null, estimatedConversationTokens: 156_000, due: true,
  });
});

test('a threshold that a fresh record and its recent messages already reach is raised, so compaction is not due every turn', async () => {
  // Right after a fold the request carries the record and the 4 most recent messages: 26,000 tokens.
  const atFloor = await planMemoryTurn({ ...turn, checkpointId: 'through-10', recentMessageLimit: 4, compactionWindow: 26_000 }, afterCheckpoint);
  assert.ok(atFloor.status === 'ready');
  assert.deepEqual(atFloor.compactionWindow, {
    target: 26_000, percentOfLimit: 80, hardLimitTokens: 1_000_000, hardLimitSetBy: 'host_budget',
    thresholdTokens: 800_000, setBy: 'percent', raisedFrom: 'target', estimatedConversationTokens: 156_000, due: false,
  });
  const above = await planMemoryTurn({ ...turn, checkpointId: 'through-10', recentMessageLimit: 4, compactionWindow: 26_001 }, afterCheckpoint);
  assert.ok(above.status === 'ready');
  assert.deepEqual([above.compactionWindow?.setBy, above.compactionWindow?.raisedFrom, above.compactionWindow?.due], ['target', null, true]);
  // Recent messages that alone pass the hard limit can raise the threshold no further than that limit.
  const tight = await planMemoryTurn({ ...turn, maxInputTokens: 20_000, checkpointId: 'through-10', recentMessageLimit: 4 }, afterCheckpoint);
  assert.ok(tight.status === 'ready' && tight.mode === 'fallback' && tight.fallbackReason === 'checkpoint_over_budget');
  assert.deepEqual(tight.compactionWindow, {
    target: null, percentOfLimit: 80, hardLimitTokens: 20_000, hardLimitSetBy: 'host_budget',
    thresholdTokens: 20_000, setBy: 'hard_limit', raisedFrom: 'percent', estimatedConversationTokens: 251_000, due: true,
  });
  const lowPercent = await planMemoryTurn({
    ...turn, maxInputTokens: 200_000, checkpointId: 'through-10', recentMessageLimit: 4, compactionPercentOfLimit: 10,
  }, afterCheckpoint);
  assert.ok(lowPercent.status === 'ready');
  assert.deepEqual(lowPercent.compactionWindow, {
    target: null, percentOfLimit: 10, hardLimitTokens: 200_000, hardLimitSetBy: 'host_budget',
    thresholdTokens: 200_000, setBy: 'hard_limit', raisedFrom: 'percent', estimatedConversationTokens: 156_000, due: false,
  });
});

test('without a message cap, the raise floor counts the newest whole groups within verbatimTailTokens', async () => {
  // Two groups fit within 20,000 tokens, so the floor is the record, those groups and the required input: 26,000 tokens.
  const tail = { ...turn, checkpointId: 'through-10', verbatimTailTokens: 20_000 };
  for (const [compactionWindow, raisedFrom] of /** @type {const} */ ([[26_000, 'target'], [26_001, null]])) {
    const plan = await planMemoryTurn({ ...tail, compactionWindow }, afterCheckpoint);
    assert.ok(plan.status === 'ready' && plan.compactionWindow);
    assert.equal(plan.compactionWindow.raisedFrom, raisedFrom, `target ${compactionWindow}`);
  }
  // One token less fits one group (16,000), and without the input the floor counts no group (6,000), as before.
  for (const settings of [{ verbatimTailTokens: 19_999 }, { verbatimTailTokens: undefined }]) {
    const plan = await planMemoryTurn({ ...tail, ...settings, compactionWindow: 16_001 }, afterCheckpoint);
    assert.ok(plan.status === 'ready' && plan.compactionWindow);
    assert.deepEqual([plan.compactionWindow.thresholdTokens, plan.compactionWindow.raisedFrom], [16_001, null], JSON.stringify(settings));
  }
  const oneGroup = await planMemoryTurn({ ...tail, verbatimTailTokens: 19_999, compactionWindow: 16_000 }, afterCheckpoint);
  assert.ok(oneGroup.status === 'ready' && oneGroup.compactionWindow?.raisedFrom === 'target');
  // A message cap, when set, is the tail the floor counts: 4 messages, two groups.
  const capped = await planMemoryTurn({ ...tail, verbatimTailTokens: 0, recentMessageLimit: 4, compactionWindow: 26_000 }, afterCheckpoint);
  assert.ok(capped.status === 'ready' && capped.compactionWindow?.raisedFrom === 'target');
  // The tail only moves the floor: what the plan sends and what it measures stay the same.
  const plain = await planMemoryTurn({ ...turn, checkpointId: 'through-10' }, afterCheckpoint);
  const withTail = await planMemoryTurn(tail, afterCheckpoint);
  assert.ok(plain.status === 'ready' && withTail.status === 'ready');
  assert.deepEqual(withTail, plain);
});

test('a malformed target, percentage, tail or model limit refuses the turn', async () => {
  for (const settings of [
    { compactionWindow: 0 }, { compactionWindow: -1 }, { compactionWindow: 1.5 }, { compactionWindow: '400000' }, { compactionWindow: null },
    { compactionWindow: 'model_limit' }, { compactionPercentOfLimit: 0 }, { compactionPercentOfLimit: 101 },
    { compactionPercentOfLimit: 80.5 }, { compactionPercentOfLimit: 0.8 }, { compactionPercentOfLimit: '80' }, { compactionPercentOfLimit: null },
    { mode: 'recent', compactionPercentOfLimit: -1 },
    { verbatimTailTokens: -1 }, { verbatimTailTokens: 1.5 }, { verbatimTailTokens: '20000' }, { verbatimTailTokens: null },
  ]) {
    const plan = await planMemoryTurn(/** @type {any} */ ({ ...turn, ...settings }), ports);
    assert.deepEqual(plan, { status: 'refused', reason: 'invalid_compaction_window', estimatorVersion: 'window-fixture-v1' },
      JSON.stringify(settings));
  }
  for (const modelMaxInputTokens of [-1, 1.5, '1000000']) {
    const plan = await planMemoryTurn(/** @type {any} */ ({ ...turn, modelMaxInputTokens }), ports);
    assert.deepEqual(plan, { status: 'refused', reason: 'budget_unavailable', estimatorVersion: 'window-fixture-v1' });
  }
});

test('Recent turns report no window, and in Compaction the report never changes what the turn sends', async () => {
  const recent = await planMemoryTurn({ ...turn, mode: 'recent', maxInputTokens: 120_000 }, ports);
  assert.ok(recent.status === 'ready');
  assert.equal('compactionWindow' in recent, false);
  const standard = await planMemoryTurn({ ...turn, maxInputTokens: 120_000 }, ports);
  const configured = await planMemoryTurn({ ...turn, maxInputTokens: 120_000, compactionWindow: 60_000, compactionPercentOfLimit: 90 }, ports);
  assert.ok(standard.status === 'ready' && configured.status === 'ready');
  const { compactionWindow: standardWindow, ...sent } = standard;
  const { compactionWindow: configuredWindow, ...configuredSent } = configured;
  assert.deepEqual(sent, {
    status: 'ready', mode: 'fallback', fallbackReason: 'checkpoint_missing', estimatorVersion: 'window-fixture-v1',
    estimatedInputTokens: 111_000, requiredInput: 'Current question', history: groups.slice(14, 25),
    selection: { state: 'budget_limited', included: 11, omitted: 14 },
  });
  assert.deepEqual(configuredSent, sent);
  assert.deepEqual([standardWindow?.thresholdTokens, configuredWindow?.thresholdTokens], [96_000, 60_000]);
  /** @type {import('@alysium/rosemary/core').MemoryTurnPorts} */
  const unpriceable = { ...ports, estimator: { ...ports.estimator,
    estimateInputTokens: (input) => input.history.length > 20 ? Number.NaN : ports.estimator.estimateInputTokens(input) } };
  const unmeasured = await planMemoryTurn({ ...turn, maxInputTokens: 120_000 }, unpriceable);
  assert.ok(unmeasured.status === 'ready');
  const { compactionWindow: unavailable, ...stillSent } = unmeasured;
  assert.deepEqual(stillSent, sent, 'an estimate the window needs never refuses the turn');
  assert.deepEqual(unavailable, {
    target: null, percentOfLimit: 80, hardLimitTokens: 120_000, hardLimitSetBy: 'host_budget',
    thresholdTokens: 96_000, setBy: 'percent', raisedFrom: null, estimatedConversationTokens: null, due: null,
  });
  const unguarded = await planMemoryTurn({ ...turn, maxInputTokens: 120_000, recentMessageLimit: 50 }, unpriceable);
  assert.ok(unguarded.status === 'ready');
  assert.deepEqual(unguarded.compactionWindow, unavailable, 'recent messages it cannot price raise nothing');
});

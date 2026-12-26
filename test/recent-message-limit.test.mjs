import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planMemoryTurn, selectMemoryHistory, planMemoryAssembly } from '@alysium/rosemary/core';

const groups = Array.from({ length: 12 }, (_, index) => ({
  sequence: index + 1, user: `Question ${index + 1}`, assistant: `Answer ${index + 1}`,
}));
/** @type {import('@alysium/rosemary/core').MemoryTurn} */
const turn = {
  conversationId: 'recent-policy', modelId: 'fixture/answer', mode: 'recent',
  requiredInput: 'Keep the whole current question.', maxInputTokens: 100, history: groups,
};
/** @type {import('@alysium/rosemary/core').MemoryTurnPorts} */
const turnPorts = {
  estimator: {
    version: 'policy-fixture-v1',
    estimateInputTokens: ({ history, checkpoint }) => 3 + history.length * 2 + (checkpoint ? 2 : 0),
  },
  checkpoints: { load: async () => ({ status: 'missing' }) },
};

test('public Recent policy varies 5/10/20 on the same source without splitting exchanges or counting current', async () => {
  for (const [recentMessageLimit, expected] of /** @type {const} */ ([
    [5, [11, 12]],
    [10, [8, 9, 10, 11, 12]],
    [20, [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]],
  ])) {
    const result = await planMemoryTurn({ ...turn, recentMessageLimit }, turnPorts);
    assert.equal(result.status, 'ready');
    assert.deepEqual(result.history.map(({ sequence }) => sequence), expected);
    assert.equal(result.requiredInput, turn.requiredInput);
    assert.equal(result.selection.state, 'policy_limited');
    assert.equal(result.selection.included, expected.length);
    assert.equal(result.selection.omitted, 12 - expected.length);
  }
});

test('Compaction applies the same count ceiling to its uncovered tail and every Recent fallback', async () => {
  const request = { ...turn, mode: /** @type {const} */ ('compaction'), checkpointId: 'record', recentMessageLimit: 5 };
  const ready = await planMemoryTurn(request, {
    ...turnPorts,
    checkpoints: { load: async () => ({ status: 'ready', checkpoint: { id: 'record', coveredThrough: 4, record: 'Earlier exchanges' } }) },
  });
  assert.ok(ready.status === 'ready' && ready.mode === 'compaction');
  assert.deepEqual(ready.history.map(({ sequence }) => sequence), [11, 12]);
  assert.deepEqual(ready.selection, { state: 'policy_limited', included: 2, omitted: 6 });
  for (const status of /** @type {const} */ (['missing', 'stale', 'revoked', 'unavailable'])) {
    const result = await planMemoryTurn(request, { ...turnPorts, checkpoints: { load: async () => ({ status }) } });
    assert.ok(result.status === 'ready' && result.mode === 'fallback');
    assert.equal(result.fallbackReason, `checkpoint_${status}`);
    assert.deepEqual(result.history.map(({ sequence }) => sequence), [11, 12]);
    assert.equal('checkpoint' in result, false);
  }
});

test('Recent rejects invalid limits explicitly instead of ignoring or rounding them', async () => {
  for (const recentMessageLimit of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, '5', '', {}]) {
    // @ts-expect-error Deliberately malformed JavaScript exercises runtime validation.
    const result = await planMemoryTurn({ ...turn, recentMessageLimit }, turnPorts);
    assert.deepEqual(result, { status: 'refused', reason: 'invalid_recent_message_limit', estimatorVersion: 'policy-fixture-v1' });
  }
});

test('zero, sub-group, empty and omitted policies retain required input while token ceilings still win', async () => {
  for (const recentMessageLimit of [0, 1]) {
    const result = await planMemoryTurn({ ...turn, recentMessageLimit }, turnPorts);
    assert.equal(result.status, 'ready');
    assert.deepEqual(result.history, []);
    assert.equal(result.requiredInput, turn.requiredInput);
    assert.equal(result.estimatedInputTokens, 3);
  }
  const empty = await planMemoryTurn({ ...turn, history: [], recentMessageLimit: 5 }, turnPorts);
  assert.ok(empty.status === 'ready');
  assert.deepEqual(empty.selection, { state: 'intact', included: 0, omitted: 0 });
  const omitted = await planMemoryTurn(turn, turnPorts);
  assert.ok(omitted.status === 'ready');
  assert.equal(omitted.history.length, 12);
  assert.equal(omitted.selection.state, 'intact');
  const bounded = await planMemoryTurn({ ...turn, recentMessageLimit: 20, maxInputTokens: 7 }, turnPorts);
  assert.ok(bounded.status === 'ready');
  assert.deepEqual(bounded.history.map(({ sequence }) => sequence), [11, 12]);
  assert.equal(bounded.selection.state, 'budget_limited');
  const refused = await planMemoryTurn({ ...turn, recentMessageLimit: 0, maxInputTokens: 2 }, turnPorts);
  assert.equal(refused.status, 'refused');
  assert.equal(refused.reason, 'required_input_overflow');
});

/** @type {import('@alysium/rosemary/core').MemoryHistoryMessage<string> & { role: 'user' }} */
const current = { id: 'current', sequence: 25, role: 'user', content: 'Whole current input' };
const rows = groups.flatMap(({ sequence, user, assistant }) => [
  { id: `u${sequence}`, sequence: sequence * 2 - 1, role: /** @type {const} */ ('user'), content: user },
  { id: `a${sequence}`, sequence: sequence * 2, role: /** @type {const} */ ('assistant'), content: assistant },
]).concat(current);
/** @type {import('@alysium/rosemary/core').MemoryHistoryRequest<number, string>} */
const historyRequest = {
  anchor: { conversationId: 'recent-policy', throughSequence: 25, admittedMessageId: 'current' },
  current, required: 2,
  budget: {
    tightest: { ceiling: 100, textFactors: { prose: 1, structured: 1, code: 1 } },
    models: [{ modelId: 'fixture/answer', ceilingState: 'verified', calibrationFamily: 'fixture', priceStep: { state: 'none_published' } }],
    conservativeFallbackCeiling: null, outputReserve: 0, toolResultReserve: 0,
  },
  limits: { pageSize: 3, blockSize: 2, attachmentBytes: 0 },
};
/** @type {import('@alysium/rosemary/core').MemoryHistoryPorts<number, string, string, never>} */
const historyPorts = {
  readPage: async ({ anchor, beforeSequence, limit }) => {
    const eligible = rows.filter(row => row.sequence <= anchor.throughSequence && (beforeSequence === null || row.sequence < beforeSequence)).reverse();
    const page = eligible.slice(0, limit);
    return { status: 'ready', rows: page, nextBeforeSequence: eligible.length > limit ? (page.at(-1)?.sequence ?? null) : null };
  },
  estimator: {
    version: 'policy-fixture-v1',
    estimateInput: ({ required, messages }) => ({ estimate: required + messages.length, estimatorVersion: 'policy-fixture-v1' }),
  },
  materialize: async ({ messages }) => ({ status: 'ready', messages: messages.map(row => row.content), attachments: [] }),
};

test('durable Recent changes 5/10/20 across pages on the same history and counts current exactly once outside the ceiling', async () => {
  for (const [recentMessageLimit, firstSequence, included] of [[5, 21, 4], [10, 15, 10], [20, 5, 20]]) {
    const result = await selectMemoryHistory({ ...historyRequest, recentMessageLimit }, historyPorts);
    assert.equal(result.status, 'selected');
    assert.equal(result.rows[0].sequence, firstSequence);
    assert.equal(result.rows.at(-1)?.id, 'current');
    assert.equal(result.rows.length, included + 1);
    assert.equal(result.included, included);
    assert.equal(result.omitted, 24 - included);
    assert.equal(result.state, 'policy_limited');
    assert.equal(result.estimatedInputTokens, included + 3);
    assert.equal(result.messages.at(-1), 'Whole current input');
  }
});

test('durable policy retains existing whole sequence blocks and embedded content without detaching tool structure', async () => {
  const input = { ...historyRequest, limits: { ...historyRequest.limits, blockSize: 4 } };
  const block = await selectMemoryHistory({ ...input, recentMessageLimit: 10 }, historyPorts);
  assert.equal(block.status, 'selected');
  assert.deepEqual(block.rows.map(row => row.sequence), [17, 18, 19, 20, 21, 22, 23, 24, 25]);
  assert.equal(block.included, 8);
  /** @type {import('@alysium/rosemary/core').MemoryHistoryRow<string>[]} */
  const source = rows.map(row => row.sequence === 23 ? { id: 'tool', sequence: 23, role: /** @type {const} */ ('tool_activity') } : row);
  source[21] = { ...rows[21], content: 'assistant with embedded tool call and result' };
  /** @type {typeof historyPorts} */
  const ports = { ...historyPorts, readPage: async ({ beforeSequence, limit }) => {
    const eligible = source.filter(row => beforeSequence === null || row.sequence < beforeSequence).reverse();
    const page = eligible.slice(0, limit);
    return { status: 'ready', rows: page, nextBeforeSequence: eligible.length > limit ? (page.at(-1)?.sequence ?? null) : null };
  } };
  const complete = await selectMemoryHistory({ ...input, recentMessageLimit: 3 }, ports);
  assert.equal(complete.status, 'selected');
  assert.deepEqual(complete.rows.map(row => row.sequence), [21, 22, 24, 25]);
  assert.equal(complete.messages[1], 'assistant with embedded tool call and result');
  const tooSmall = await selectMemoryHistory({ ...input, recentMessageLimit: 2 }, ports);
  assert.equal(tooSmall.status, 'selected');
  assert.deepEqual(tooSmall.rows, [current]);
});

test('durable policy handles zero, odd, empty, pre-save and invalid input while respecting smaller token budgets', async () => {
  for (const recentMessageLimit of [0, 1]) {
    const selected = await selectMemoryHistory({ ...historyRequest, recentMessageLimit }, historyPorts);
    assert.equal(selected.status, 'selected');
    assert.deepEqual(selected.rows, [current]);
    assert.equal(selected.estimatedInputTokens, 3);
  }
  const empty = await selectMemoryHistory({ ...historyRequest, recentMessageLimit: 0 }, { ...historyPorts, readPage: async () => ({ status: 'ready', rows: [current], nextBeforeSequence: null }) });
  assert.equal(empty.status, 'selected');
  assert.equal(empty.state, 'intact');
  assert.equal(empty.omitted, 0);
  const preSave = await selectMemoryHistory({ ...historyRequest, anchor: { conversationId: 'recent-policy', throughSequence: 24 }, recentMessageLimit: 5 }, historyPorts);
  assert.equal(preSave.status, 'selected');
  assert.deepEqual(preSave.rows.map(row => row.sequence), [21, 22, 23, 24, 25]);
  for (const recentMessageLimit of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, '5', '', {}]) {
    // @ts-expect-error Deliberately malformed JavaScript exercises runtime validation.
    const invalid = await selectMemoryHistory({ ...historyRequest, recentMessageLimit }, { ...historyPorts, readPage: async () => assert.fail('invalid policy must not read history') });
    assert.equal(invalid.status, 'refused');
    assert.equal(invalid.reason, 'invalid_recent_message_limit');
  }
  const budget = { ...historyRequest.budget, tightest: { ...historyRequest.budget.tightest, ceiling: 7 } };
  const bounded = await selectMemoryHistory({ ...historyRequest, recentMessageLimit: 20, budget }, historyPorts);
  assert.equal(bounded.status, 'selected');
  assert.deepEqual(bounded.rows.map(row => row.sequence), [21, 22, 23, 24, 25]);
  assert.equal(bounded.estimatedInputTokens, 7);
  assert.equal(bounded.state, 'budget_limited');
  const refused = await selectMemoryHistory({ ...historyRequest, recentMessageLimit: 0, required: 8, budget }, historyPorts);
  assert.equal(refused.status, 'refused');
  assert.equal(refused.reason, 'required_input_overflow');
});

const binding = { configurationDigest: 'fixture', routeRevision: '1', authorizationEpoch: 1, entitlementEpoch: 1, lineageEpoch: 1, rolloutGeneration: 1 };
/** @type {import('@alysium/rosemary/core').MemoryAssemblyRequest<number, string>} */
const assemblyRequest = {
  history: { ...historyRequest, recentMessageLimit: 5 }, lifecycle: 'admitted',
  context: { mode: 'stored', checkpoint: { mode: 'enabled', checkpointId: 'record', estimationModelFamily: 'fixture', framingAndOvershootReserve: 1 } },
};
/** @type {import('@alysium/rosemary/core').MemoryAssemblyPorts<number, string, string, never>} */
const assemblyPorts = {
  ...historyPorts, readRequestLocalPage: historyPorts.readPage,
  readCheckpoint: async () => ({ status: 'ready', metadata: {
    checkpointId: 'record', revision: '1', coveredThrough: 10, conversationId: 'recent-policy', binding,
    writerContractId: 'fixture-writer', estimatedTokens: 2, estimatorVersion: 'policy-fixture-v1', modelFamily: 'fixture',
  } }),
  readAuthority: async () => ({ status: 'ready', binding }),
  readLineage: async () => ({ status: 'verified', gapBeforeReach: false }),
  qualifiedAnswerModels: async () => ['fixture/answer'],
};

test('assembly applies the policy to checkpoint tails, reports uncovered gaps, and reuses it on every fallback', async () => {
  const compact = await planMemoryAssembly(assemblyRequest, assemblyPorts);
  assert.equal(compact.status, 'selected');
  assert.ok(compact.mode === 'checkpoint_tail');
  assert.deepEqual(compact.rowIds, ['u11', 'a11', 'u12', 'a12', 'current']);
  assert.equal(compact.tailCoverage, 'gap');
  assert.equal(compact.omitted, 10);
  assert.equal(compact.estimatedInputTokens, 10);
  for (const status of /** @type {const} */ (['missing', 'stale', 'revoked', 'unavailable'])) {
    const fallback = await planMemoryAssembly(assemblyRequest, { ...assemblyPorts, readCheckpoint: async () => ({ status }) });
    assert.equal(fallback.status, 'selected');
    assert.ok(fallback.mode === 'bounded_fallback');
    assert.equal(fallback.reason, `checkpoint_${status}`);
    assert.deepEqual(fallback.rowIds, ['u11', 'a11', 'u12', 'a12', 'current']);
    assert.equal('checkpoint' in fallback, false);
  }
  const missing = await planMemoryAssembly({ ...assemblyRequest, context: { mode: 'stored', checkpoint: { mode: 'enabled', estimationModelFamily: 'fixture', framingAndOvershootReserve: 1 } } }, assemblyPorts);
  assert.ok(missing.status === 'selected' && missing.mode === 'bounded_fallback');
  assert.equal(missing.reason, 'checkpoint_missing');
  const local = await planMemoryAssembly({ ...assemblyRequest, context: { mode: 'request_local' } }, assemblyPorts);
  assert.ok(local.status === 'selected' && local.mode === 'request_local');
  assert.deepEqual(local.rowIds, ['u11', 'a11', 'u12', 'a12', 'current']);
});

test('checkpoint overhead can force bounded fallback even with zero recent history', async () => {
  /** @type {import('@alysium/rosemary/core').CheckpointReadPort} */
  const checkpoint = { load: async () => ({ status: 'ready', checkpoint: { id: 'record', coveredThrough: 4, record: 'Earlier exchanges' } }) };
  const zero = await planMemoryTurn({ ...turn, mode: 'compaction', checkpointId: 'record', recentMessageLimit: 0 }, { ...turnPorts, checkpoints: checkpoint });
  assert.ok(zero.status === 'ready' && zero.mode === 'compaction');
  assert.deepEqual(zero.history, []);
  assert.equal(zero.selection.omitted, 8);
  const small = await planMemoryTurn({ ...turn, mode: 'compaction', checkpointId: 'record', recentMessageLimit: 0, maxInputTokens: 4 }, { ...turnPorts, checkpoints: checkpoint });
  assert.ok(small.status === 'ready' && small.mode === 'fallback');
  assert.equal(small.fallbackReason, 'checkpoint_over_budget');
  assert.deepEqual(small.history, []);
  const missing = await planMemoryTurn({ ...turn, mode: 'compaction', recentMessageLimit: 5 }, turnPorts);
  assert.ok(missing.status === 'ready' && missing.mode === 'fallback');
  assert.equal(missing.fallbackReason, 'checkpoint_missing');
  assert.deepEqual(missing.history.map(group => group.sequence), [11, 12]);
  const throwing = await planMemoryTurn({ ...turn, mode: 'compaction', checkpointId: 'record', recentMessageLimit: 5 }, { ...turnPorts, checkpoints: { load: async () => { throw new Error('unavailable'); } } });
  assert.ok(throwing.status === 'ready' && throwing.mode === 'fallback');
  assert.equal(throwing.fallbackReason, 'checkpoint_unavailable');
  assert.equal(throwing.history.length, 2);
  const fallback = await planMemoryAssembly(assemblyRequest, { ...assemblyPorts, readCheckpoint: async (input) => {
    const loaded = await assemblyPorts.readCheckpoint(input);
    assert.ok(loaded.status === 'ready');
    return { ...loaded, metadata: { ...loaded.metadata, estimatedTokens: 100 } };
  } });
  assert.ok(fallback.status === 'selected' && fallback.mode === 'bounded_fallback');
  assert.equal(fallback.reason, 'checkpoint_over_budget');
  assert.deepEqual(fallback.rowIds, ['u11', 'a11', 'u12', 'a12', 'current']);
});
